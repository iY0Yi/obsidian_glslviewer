import { App, Component } from 'obsidian';
import { TextureManager } from './texture-manager';
import { ShaderCompiler } from './shader-compiler';
import { MultiPass } from './multi-pass';
import { PassConfig } from '../types/shader-config';

const isWebGL2Context = (context: unknown): context is WebGL2RenderingContext =>
	typeof WebGL2RenderingContext !== 'undefined' && context instanceof WebGL2RenderingContext;

const isWebGLContext = (context: unknown): context is WebGLRenderingContext =>
	typeof WebGLRenderingContext !== 'undefined' && context instanceof WebGLRenderingContext;

type ShaderUniformName =
	| 'iResolution'
	| 'iTime'
	| 'iTimeDelta'
	| 'iFrame'
	| 'iMouse'
	| 'iDate'
	| 'iChannel0'
	| 'iChannel1'
	| 'iChannel2'
	| 'iChannel3'
	| 'iChannelResolution';

export class GLSLRenderer extends Component {
	private canvas: HTMLCanvasElement | null;
	private gl: WebGLRenderingContext | null;
	private program: WebGLProgram | null = null;
	private animationId: number | null = null;
	// フレームベースの時間管理
	private currentTime: number = 0.0;
	private readonly targetFPS: number = 60;
	private readonly frameDelta: number = 1.0 / 60; // 1/60秒
	private frameCount: number = 0;
	private uniforms: Partial<Record<ShaderUniformName, WebGLUniformLocation>> = {};
	private textureManager: TextureManager | null;
	private shaderCompiler: ShaderCompiler | null;
	private app: App | null;
	public isWebGL2: boolean;
	private isDestroyed: boolean = false; // Track if onunload has been called
	private contextLost: boolean = false;
	private multiPass: MultiPass | null = null;
	private frameLimit: number = Infinity;
	private onContextLostCallback: (() => void) | null = null;

	// Ping-pong floating-point FBO state (multi-pass / feedback accumulation)
	private usePingPong: boolean = false;
	private pingPongChannel: number = 0;
	private pingPongFBOs: (WebGLFramebuffer | null)[] = [null, null];
	private pingPongTextures: (WebGLTexture | null)[] = [null, null];
	private pingPongReadIndex: number = 0;
	private pingPongWidth: number = 0;
	private pingPongHeight: number = 0;
	private pingPongFloatMode: 'rgba32f' | 'rgba16f' | 'rgba8' = 'rgba8';
	private blitProgram: WebGLProgram | null = null;
	private blitTexUniform: WebGLUniformLocation | null = null;
	private blitResUniform: WebGLUniformLocation | null = null;
	private quadBuffer: WebGLBuffer | null = null;

	// Mouse tracking (Shadertoy compatible)
	private mousePosX: number = 0;
	private mousePosY: number = 0;
	private mouseOriX: number = 0;
	private mouseOriY: number = 0;
	private mouseIsDown: boolean = false;

	constructor(canvas: HTMLCanvasElement, app: App) {
		super();
		this.canvas = canvas;
		this.app = app;

		// Try WebGL2 first, fallback to WebGL1
		const requestedWebGL2 = canvas.getContext('webgl2');
		if (isWebGL2Context(requestedWebGL2)) {
			this.gl = requestedWebGL2;
			this.isWebGL2 = true;
		} else {
			const requestedWebGL = canvas.getContext('webgl') ?? canvas.getContext('experimental-webgl');
			if (!isWebGLContext(requestedWebGL)) {
				throw new Error('WebGL not supported');
			}
			this.gl = requestedWebGL;
			this.isWebGL2 = false;
		}

		const gl = this.gl;
		if (!gl) {
			throw new Error('WebGL context initialization failed');
		}

		// Handle WebGL context loss (prevents app crash on mobile GPU timeout)
		canvas.addEventListener('webglcontextlost', (e) => {
			e.preventDefault(); // Prevent default to allow possible restore
			this.contextLost = true;
			this.pause();
			if (this.onContextLostCallback) {
				this.onContextLostCallback();
			}
		});
		canvas.addEventListener('webglcontextrestored', () => {
			// Context is restored but all resources are invalidated.
			// Mark as lost so the viewer shows an error rather than rendering garbage.
			this.contextLost = true;
		});

		// Initialize managers
		this.textureManager = new TextureManager(gl, this.app);
		this.shaderCompiler = new ShaderCompiler(gl, this.isWebGL2);
	}

	/**
	 * Called when the component is loaded via addChild() + load().
	 * Set up mouse tracking here since registerDomEvent only works after load.
	 */
	onload() {
		this.setupMouseTracking();
	}


	private setupMouseTracking() {
		if (!this.canvas) return;

		const calcMouseX = (ev: MouseEvent): number => {
			if (!this.canvas) return 0;
			const rect = this.canvas.getBoundingClientRect();
			return Math.floor(((ev.clientX - rect.left) / (rect.right - rect.left)) * this.canvas.width);
		};

		const calcMouseY = (ev: MouseEvent): number => {
			if (!this.canvas) return 0;
			const rect = this.canvas.getBoundingClientRect();
			return Math.floor(this.canvas.height - ((ev.clientY - rect.top) / (rect.bottom - rect.top)) * this.canvas.height);
		};

		const onCanvas = (ev: MouseEvent): boolean => {
			if (!this.canvas) return false;
			const rect = this.canvas.getBoundingClientRect();
			return ev.clientX >= rect.left && ev.clientX <= rect.right &&
				ev.clientY >= rect.top && ev.clientY <= rect.bottom;
		};

		// Use Component's registerDomEvent for automatic cleanup when unloaded
		this.registerDomEvent(this.canvas, 'mousedown', (mouseEvent) => {
			if (mouseEvent.button === 2 || !onCanvas(mouseEvent)) return; // Skip right click or outside canvas

			this.mouseIsDown = true;
			this.mouseOriX = calcMouseX(mouseEvent);
			this.mouseOriY = calcMouseY(mouseEvent);
			this.mousePosX = this.mouseOriX;
			this.mousePosY = this.mouseOriY;
		});

		this.registerDomEvent(this.canvas, 'mouseup', (mouseEvent) => {
			if (!onCanvas(mouseEvent)) return;

			this.mouseIsDown = false;
			// Make click origin negative when released (Shadertoy behavior)
			this.mouseOriX = Math.abs(this.mouseOriX) * -1;
			this.mouseOriY = Math.abs(this.mouseOriY) * -1;
		});

		this.registerDomEvent(this.canvas, 'mousemove', (mouseEvent) => {
			if (!onCanvas(mouseEvent)) return;

			if (this.mouseIsDown) {
				// Update position during drag
				this.mousePosX = calcMouseX(mouseEvent);
				this.mousePosY = calcMouseY(mouseEvent);
				// Keep origin positive during drag
				this.mouseOriX = Math.abs(this.mouseOriX);
				this.mouseOriY = Math.abs(this.mouseOriY);
			}
		});

		this.registerDomEvent(this.canvas, 'mouseleave', () => {
			if (this.mouseIsDown) {
				this.mouseIsDown = false;
				this.mouseOriX = Math.abs(this.mouseOriX) * -1;
				this.mouseOriY = Math.abs(this.mouseOriY) * -1;
			}
		});
	}

	loadShader(fragmentShader: string): { success: boolean; error?: string } {
		if (!this.shaderCompiler || !this.gl) {
			return { success: false, error: 'Renderer not initialized' };
		}

		// Check if the WebGL context is already lost before attempting compilation.
		// This is distinct from the runtime 'webglcontextlost' event handler —
		// it catches cases where the context was destroyed beforehand
		// (e.g., a previous shader's GPU timeout on another viewer in the same page).
		if (this.gl.isContextLost()) {
			this.contextLost = true;
			return { success: false, error: 'WebGL context is already lost. Another shader may have caused a GPU crash.' };
		}

		try {
			const result = this.shaderCompiler.compileProgram(fragmentShader);
			if (!result.success) {
				return result;
			}

			this.program = result.program;
			this.setupUniforms();
			this.setupGeometry();
			return { success: true };
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			return { success: false, error: errorMessage };
		}
	}

	/**
	 * Load a multi-pass shader. Playback stops after `frames` frames and keeps the last picture.
	 */
	async loadPasses(passes: PassConfig[], sources: string[], frames?: number): Promise<void> {
		const gl = this.gl;
		if (!gl || !this.app) throw new Error('Renderer not initialized');
		if (gl.isContextLost()) {
			this.contextLost = true;
			throw new Error('WebGL context is already lost. Another shader may have caused a GPU crash.');
		}
		if (!isWebGL2Context(gl)) throw new Error('Multi-pass shaders need WebGL2.');
		this.multiPass = new MultiPass(gl, this.app);
		this.frameLimit = frames ?? Infinity;
		await this.multiPass.load(passes, sources);
	}

	private renderPasses(multiPass: MultiPass, time: number) {
		if (!this.canvas || this.contextLost) return;
		multiPass.render(this.canvas.width, this.canvas.height, {
			time,
			timeDelta: this.frameDelta,
			frame: this.frameCount++,
			mouse: [this.mousePosX, this.mousePosY, this.mouseOriX, this.mouseOriY],
		});
	}

	/**
	 * Draw a multi-pass still. Waits for the GPU between frames, so a heavy shader does not freeze the app.
	 */
	async capturePasses(quality: number = 0.92): Promise<Blob | null> {
		const { multiPass, canvas } = this;
		if (!multiPass || !canvas) return null;
		const frames = Number.isFinite(this.frameLimit) ? this.frameLimit : 1;
		for (let i = 0; i < frames; i++) {
			if (i > 0) await multiPass.finish();
			if (this.isDestroyed || this.contextLost) return null;
			// A single frame uses iTime = 1, like single-pass thumbnails.
			this.renderPasses(multiPass, frames === 1 ? 1 : (i + 1) * this.frameDelta);
		}
		return new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
	}

	private setupUniforms() {
		if (!this.program || !this.gl) {
			throw new Error('Renderer not initialized');
		}

		const program = this.program;
		const gl = this.gl;
		gl.useProgram(program);
		this.uniforms = {};

		const assignUniform = (uniformName: ShaderUniformName) => {
			const location = gl.getUniformLocation(program, uniformName);
			if (location) {
				this.uniforms[uniformName] = location;
			}
		};

		// Get uniform locations (Shadertoy standard uniforms)
		assignUniform('iResolution');
		assignUniform('iTime');
		assignUniform('iTimeDelta');
		assignUniform('iFrame');
		assignUniform('iMouse');
		assignUniform('iDate');

		// Texture uniforms
		assignUniform('iChannel0');
		assignUniform('iChannel1');
		assignUniform('iChannel2');
		assignUniform('iChannel3');

		// Texture resolution uniforms
		assignUniform('iChannelResolution');
	}

	private setupGeometry() {
		if (!this.program || !this.gl) {
			throw new Error('Renderer not initialized');
		}

		const program = this.program;
		const gl = this.gl;

		// Create a full-screen quad
		const positions = new Float32Array([
			-1, -1,
			1, -1,
			-1, 1,
			1, 1,
		]);

		if (this.quadBuffer) {
			gl.deleteBuffer(this.quadBuffer);
		}
		const buffer = gl.createBuffer();
		this.quadBuffer = buffer;
		gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
		gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);

		// WebGL1/2 both use the same attribute functions, but attribute name is 'position'
		const positionLocation = gl.getAttribLocation(program, 'position');
		if (positionLocation === -1) {
			throw new Error('Required attribute position not found');
		}
		gl.enableVertexAttribArray(positionLocation);
		gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
	}

	/**
	 * Enable floating-point ping-pong FBO feedback on the specified iChannel slot (0..3).
	 * Allows progressive accumulation, state buffers, and front-to-back slice rendering.
	 */
	enablePingPong(channelIndex: number = 0): void {
		this.usePingPong = true;
		this.pingPongChannel = Math.max(0, Math.min(3, Math.floor(channelIndex)));
		this.frameCount = 0;
		this.currentTime = 0.0;
		if (this.gl && this.canvas) {
			this.initPingPongBuffers();
		}
	}

	/**
	 * Clear both ping-pong FBOs and reset frame counter to 0.
	 */
	resetPingPong(): void {
		if (!this.gl || !this.usePingPong) return;
		const gl = this.gl;
		this.frameCount = 0;
		this.currentTime = 0.0;
		this.pingPongReadIndex = 0;
		for (let i = 0; i < 2; i++) {
			const fbo = this.pingPongFBOs[i];
			if (fbo) {
				gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
				gl.clearColor(0, 0, 0, 0);
				gl.clear(gl.COLOR_BUFFER_BIT);
			}
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
	}

	getPingPongFormat(): 'rgba32f' | 'rgba16f' | 'rgba8' {
		return this.pingPongFloatMode;
	}

	private destroyPingPongBuffers(): void {
		if (!this.gl) return;
		const gl = this.gl;
		for (let i = 0; i < 2; i++) {
			if (this.pingPongFBOs[i]) {
				gl.deleteFramebuffer(this.pingPongFBOs[i]);
				this.pingPongFBOs[i] = null;
			}
			if (this.pingPongTextures[i]) {
				gl.deleteTexture(this.pingPongTextures[i]);
				this.pingPongTextures[i] = null;
			}
		}
		this.pingPongWidth = 0;
		this.pingPongHeight = 0;
		this.pingPongReadIndex = 0;
	}

	private createBlitProgram(): void {
		if (!this.gl || !this.shaderCompiler || this.blitProgram) return;
		const gl = this.gl;
		const blitFrag = this.isWebGL2
			? `#version 300 es
precision highp float;
uniform sampler2D uBuffer;
out vec4 fragColor;
void main() {
	vec3 col = texelFetch(uBuffer, ivec2(gl_FragCoord.xy), 0).rgb;
	fragColor = vec4(col, 1.0);
}`
			: `precision mediump float;
uniform sampler2D uBuffer;
uniform vec2 uResolution;
void main() {
	vec3 col = texture2D(uBuffer, gl_FragCoord.xy / max(uResolution, vec2(1.0))).rgb;
	gl_FragColor = vec4(col, 1.0);
}`;
		const result = this.shaderCompiler.compileProgram(blitFrag);
		if (result.success) {
			this.blitProgram = result.program;
			this.blitTexUniform = gl.getUniformLocation(this.blitProgram, 'uBuffer');
			this.blitResUniform = gl.getUniformLocation(this.blitProgram, 'uResolution');
		}
	}

	private tryCreatePingPongPair(width: number, height: number, mode: 'rgba32f' | 'rgba16f' | 'rgba8'): boolean {
		if (!this.gl) return false;
		const gl = this.gl;
		let internalFormat: number = gl.RGBA;
		let format: number = gl.RGBA;
		let type: number = gl.UNSIGNED_BYTE;

		if (this.isWebGL2 && isWebGL2Context(gl)) {
			if (mode === 'rgba32f') {
				if (!gl.getExtension('EXT_color_buffer_float')) return false;
				internalFormat = gl.RGBA32F;
				format = gl.RGBA;
				type = gl.FLOAT;
			} else if (mode === 'rgba16f') {
				if (!gl.getExtension('EXT_color_buffer_half_float') && !gl.getExtension('EXT_color_buffer_float')) {
					return false;
				}
				internalFormat = gl.RGBA16F;
				format = gl.RGBA;
				type = gl.HALF_FLOAT;
			}
		} else if (mode !== 'rgba8') {
			return false;
		}

		const fbos: WebGLFramebuffer[] = [];
		const textures: WebGLTexture[] = [];

		for (let i = 0; i < 2; i++) {
			const tex = gl.createTexture();
			const fbo = gl.createFramebuffer();
			if (!tex || !fbo) {
				if (tex) gl.deleteTexture(tex);
				if (fbo) gl.deleteFramebuffer(fbo);
				for (const t of textures) gl.deleteTexture(t);
				for (const f of fbos) gl.deleteFramebuffer(f);
				return false;
			}

			gl.bindTexture(gl.TEXTURE_2D, tex);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
			gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, width, height, 0, format, type, null);

			gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);

			const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
			if (status !== gl.FRAMEBUFFER_COMPLETE) {
				gl.deleteTexture(tex);
				gl.deleteFramebuffer(fbo);
				for (const t of textures) gl.deleteTexture(t);
				for (const f of fbos) gl.deleteFramebuffer(f);
				gl.bindFramebuffer(gl.FRAMEBUFFER, null);
				return false;
			}

			gl.clearColor(0, 0, 0, 0);
			gl.clear(gl.COLOR_BUFFER_BIT);

			textures.push(tex);
			fbos.push(fbo);
		}

		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.bindTexture(gl.TEXTURE_2D, null);

		this.pingPongFBOs = fbos;
		this.pingPongTextures = textures;
		this.pingPongWidth = width;
		this.pingPongHeight = height;
		this.pingPongReadIndex = 0;
		this.pingPongFloatMode = mode;
		return true;
	}

	private initPingPongBuffers(): void {
		if (!this.gl || !this.canvas) return;
		const width = Math.max(1, this.canvas.width);
		const height = Math.max(1, this.canvas.height);

		this.destroyPingPongBuffers();
		this.createBlitProgram();

		// Prefer full RGBA32F, gracefully fall back to RGBA16F then RGBA8
		if (
			!this.tryCreatePingPongPair(width, height, 'rgba32f') &&
			!this.tryCreatePingPongPair(width, height, 'rgba16f')
		) {
			this.tryCreatePingPongPair(width, height, 'rgba8');
		}
	}

	private bindQuadForProgram(program: WebGLProgram): void {
		if (!this.gl || !this.quadBuffer) return;
		const gl = this.gl;
		gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
		const positionLocation = gl.getAttribLocation(program, 'position');
		if (positionLocation !== -1) {
			gl.enableVertexAttribArray(positionLocation);
			gl.vertexAttribPointer(positionLocation, 2, gl.FLOAT, false, 0, 0);
		}
	}

	private blitPingPongToScreen(): void {
		if (!this.gl || !this.canvas || !this.blitProgram) return;
		const readTex = this.pingPongTextures[this.pingPongReadIndex];
		if (!readTex) return;

		const gl = this.gl;
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		gl.viewport(0, 0, this.canvas.width, this.canvas.height);
		gl.useProgram(this.blitProgram);
		this.bindQuadForProgram(this.blitProgram);

		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, readTex);
		if (this.blitTexUniform) {
			gl.uniform1i(this.blitTexUniform, 0);
		}
		if (this.blitResUniform) {
			gl.uniform2f(this.blitResUniform, this.canvas.width, this.canvas.height);
		}

		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	play() {
		if (this.animationId) return;

		// 初回再生時のみ時間をリセット
		if (this.frameCount === 0) {
			this.currentTime = 0.0;
		}
		// 一時停止からの再開時は何もしない（時間は続きから）

		this.animate();
	}

	pause() {
		if (this.animationId) {
			cancelAnimationFrame(this.animationId);
			this.animationId = null;
		}
	}

	private animate = () => {
		if (this.contextLost) {
			this.pause();
			return;
		}
		if (this.frameCount >= this.frameLimit) {
			this.animationId = null;
			return;
		}
		this.render();
		this.animationId = requestAnimationFrame(this.animate);
	}

	private render(presentToScreen: boolean = true) {
		if (this.multiPass) {
			this.currentTime += this.frameDelta;
			this.renderPasses(this.multiPass, this.currentTime);
			return;
		}
		if (!this.program || !this.gl || this.contextLost) return;

		const gl = this.gl;
		if (!this.canvas) return;

		// Ensure ping-pong buffers match canvas dimensions when active
		if (this.usePingPong && (
			!this.pingPongFBOs[0] ||
			this.pingPongWidth !== this.canvas.width ||
			this.pingPongHeight !== this.canvas.height
		)) {
			this.initPingPongBuffers();
		}

		const writeIndex = 1 - this.pingPongReadIndex;
		const useFBO = this.usePingPong && !!this.pingPongFBOs[writeIndex] && !!this.pingPongTextures[this.pingPongReadIndex];

		if (useFBO) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, this.pingPongFBOs[writeIndex]);
		} else {
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		}

		gl.useProgram(this.program);
		this.bindQuadForProgram(this.program);

		// Set viewport
		gl.viewport(0, 0, this.canvas.width, this.canvas.height);

		// Frame index & time update
		// In ping-pong mode, start iFrame at 0 on the first frame (Shadertoy convention).
		const uniformFrame = this.usePingPong ? this.frameCount : this.frameCount + 1;
		this.currentTime += this.frameDelta;
		this.frameCount++;

		// Shadertoy standard uniforms
		const resolutionUniform = this.uniforms.iResolution;
		if (resolutionUniform) {
			gl.uniform3f(resolutionUniform, this.canvas.width, this.canvas.height, 1.0);
		}
		const timeUniform = this.uniforms.iTime;
		if (timeUniform) {
			gl.uniform1f(timeUniform, this.currentTime);
		}
		const timeDeltaUniform = this.uniforms.iTimeDelta;
		if (timeDeltaUniform) {
			gl.uniform1f(timeDeltaUniform, this.frameDelta);
		}
		const frameUniform = this.uniforms.iFrame;
		if (frameUniform) {
			gl.uniform1i(frameUniform, uniformFrame);
		}

		// Mouse position (Shadertoy compatible)
		const mouseUniform = this.uniforms.iMouse;
		if (mouseUniform) {
			gl.uniform4f(mouseUniform, this.mousePosX, this.mousePosY, this.mouseOriX, this.mouseOriY);
		}

		// Date uniform (year, month, day, seconds)
		const dateUniform = this.uniforms.iDate;
		if (dateUniform) {
			const now = new Date();
			gl.uniform4f(dateUniform,
				now.getFullYear(),
				now.getMonth(),
				now.getDate(),
				now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()
			);
		}

		// Bind image textures
		if (this.textureManager) {
			this.textureManager.bindTextures(this.uniforms);
		}

		// Override the configured feedback channel with previous frame's FBO texture
		if (useFBO) {
			const readTex = this.pingPongTextures[this.pingPongReadIndex];
			const chName = `iChannel${this.pingPongChannel}` as ShaderUniformName;
			const chUniform = this.uniforms[chName];
			if (readTex && chUniform) {
				gl.activeTexture(gl.TEXTURE0 + this.pingPongChannel);
				gl.bindTexture(gl.TEXTURE_2D, readTex);
				gl.uniform1i(chUniform, this.pingPongChannel);
			}
		}

		// Set texture resolutions
		this.updateTextureResolutions();

		// Draw
		if (!useFBO) {
			gl.clearColor(0, 0, 0, 1);
			gl.clear(gl.COLOR_BUFFER_BIT);
		}
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

		if (useFBO) {
			this.pingPongReadIndex = writeIndex;
			if (presentToScreen) {
				this.blitPingPongToScreen();
			}
		}
	}

	async loadTexture(channelIndex: number, imagePath: string): Promise<boolean> {
		if (!this.textureManager) return false;
		return this.textureManager.loadTexture(channelIndex, imagePath);
	}

	private updateTextureResolutions() {
		const channelResolutionUniform = this.uniforms.iChannelResolution;
		if (!this.program || !channelResolutionUniform || !this.gl || !this.textureManager) return;

		// Create array for all channel resolutions [iChannel0, iChannel1, iChannel2, iChannel3]
		const resolutions: number[] = [];
		for (let i = 0; i < 4; i++) {
			if (this.usePingPong && i === this.pingPongChannel && this.canvas) {
				resolutions.push(this.canvas.width, this.canvas.height, 1.0);
			} else {
				const resolution = this.textureManager.getTextureResolution(`iChannel${i}`);
				resolutions.push(resolution[0], resolution[1], resolution[2]); // width, height, depth
			}
		}

		// Send as vec3 array to shader
		this.gl.uniform3fv(channelResolutionUniform, resolutions);
	}

	/**
	 * Render N accumulated frames (for progressive/multi-pass still images) and capture as JPEG blob.
	 */
	async captureAccumulated(frames: number, quality: number = 0.92): Promise<Blob | null> {
		if (!this.program || !this.canvas) {
			return null;
		}
		const totalFrames = Math.max(1, Math.floor(frames));
		try {
			if (this.usePingPong) {
				this.resetPingPong();
			}
			for (let i = 0; i < totalFrames; i++) {
				this.render(i === totalFrames - 1);
			}
			return new Promise<Blob | null>((resolve) => {
				if (!this.canvas) {
					resolve(null);
					return;
				}
				this.canvas.toBlob((blob) => {
					resolve(blob);
				}, 'image/jpeg', quality);
			});
		} catch {
			return null;
		}
	}

	/**
	 * Capture current frame as JPEG image
	 * @param quality JPEG quality (0.0 to 1.0)
	 * @returns Promise that resolves to JPEG blob
	 */
	async captureFrame(quality: number = 0.8): Promise<Blob | null> {
		if (!this.program || !this.canvas) {
			return null;
		}

		try {
			// Ensure we have a fresh render
			this.render();

			// Convert canvas to blob
			return new Promise<Blob | null>((resolve) => {
				if (!this.canvas) {
					resolve(null);
					return;
				}
				this.canvas.toBlob((blob) => {
					resolve(blob);
				}, 'image/jpeg', quality);
			});
		} catch {
			return null;
		}
	}

	/**
 * Capture frame at a specific time without waiting
 * @param timeSeconds Time value for iTime uniform (default: 1.0 second)
 * @param quality JPEG quality (0.0 to 1.0)
 * @returns Promise that resolves to JPEG blob
 */
	async captureAtTime(timeSeconds: number = 1.0, quality: number = 0.8): Promise<Blob | null> {
		if (!this.program || !this.canvas) {
			return null;
		}

		try {
			// Render one frame with the specified time
			this.renderAtTime(timeSeconds);

			// Convert canvas to blob
			return new Promise<Blob | null>((resolve) => {
				if (!this.canvas) {
					resolve(null);
					return;
				}
				this.canvas.toBlob((blob) => {
					resolve(blob);
				}, 'image/jpeg', quality);
			});
		} catch {
			return null;
		}
	}

	/**
	 * Render a single frame with a specific time value
	 * @param timeSeconds Time value for iTime uniform
	 */
	private renderAtTime(timeSeconds: number) {
		if (!this.program || !this.gl || !this.canvas) return;

		const gl = this.gl;
		gl.useProgram(this.program);

		// Set viewport
		gl.viewport(0, 0, this.canvas.width, this.canvas.height);

		// Update uniforms with specified time
		const resolutionUniform = this.uniforms.iResolution;
		if (resolutionUniform) {
			gl.uniform3f(resolutionUniform, this.canvas.width, this.canvas.height, 1.0);
		}
		const timeUniform = this.uniforms.iTime;
		if (timeUniform) {
			gl.uniform1f(timeUniform, timeSeconds);
		}
		const timeDeltaUniform = this.uniforms.iTimeDelta;
		if (timeDeltaUniform) {
			gl.uniform1f(timeDeltaUniform, 0.016); // Assume ~60fps
		}
		const frameUniform = this.uniforms.iFrame;
		if (frameUniform) {
			gl.uniform1i(frameUniform, Math.floor(timeSeconds * 60)); // Approximate frame count
		}

		// Mouse position (use current values)
		const mouseUniform = this.uniforms.iMouse;
		if (mouseUniform) {
			gl.uniform4f(mouseUniform, this.mousePosX, this.mousePosY, this.mouseOriX, this.mouseOriY);
		}

		// Date uniform (use current date)
		const dateUniform = this.uniforms.iDate;
		if (dateUniform) {
			const now = new Date();
			gl.uniform4f(dateUniform,
				now.getFullYear(),
				now.getMonth(),
				now.getDate(),
				now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()
			);
		}

		// Bind textures
		if (this.textureManager) {
			this.textureManager.bindTextures(this.uniforms);
		}

		// Set texture resolutions
		this.updateTextureResolutions();

		// Draw
		gl.clearColor(0, 0, 0, 1);
		gl.clear(gl.COLOR_BUFFER_BIT);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	/**
	 * Register a callback for when WebGL context is lost (e.g., GPU timeout on mobile)
	 */
	onContextLost(callback: () => void): void {
		this.onContextLostCallback = callback;
	}

	/**
	 * Check if the WebGL context has been lost
	 */
	getContextLost(): boolean {
		return this.contextLost;
	}

	/**
	 * Get the canvas element for this renderer
	 */
	getCanvas(): HTMLCanvasElement {
		if (!this.canvas) {
			throw new Error('Canvas is not available (renderer destroyed)');
		}
		return this.canvas;
	}

	onunload() {
		if (this.isDestroyed) return; // Prevent multiple calls
		this.isDestroyed = true;

		// Stop animation first
		this.pause();

		// Event listeners are automatically cleaned up by Component.unload()

		// Clean up WebGL resources
		if (this.textureManager) {
			this.textureManager.destroy();
		}

		this.destroyPingPongBuffers();
		this.multiPass?.destroy();
		this.multiPass = null;

		if (this.gl) {
			if (this.blitProgram) {
				this.gl.deleteProgram(this.blitProgram);
				this.blitProgram = null;
			}
			if (this.quadBuffer) {
				this.gl.deleteBuffer(this.quadBuffer);
				this.quadBuffer = null;
			}
			if (this.program) {
				this.gl.deleteProgram(this.program);
				this.program = null;
			}
		}

		// Clear uniforms references
		this.uniforms = {};

		// Clear references to help with garbage collection (now type-safe)
		this.canvas = null;
		this.gl = null;
		this.textureManager = null;
		this.shaderCompiler = null;
		this.app = null;
	}
}
