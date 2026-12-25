import { App } from 'obsidian';
import { PassConfig } from '../types/shader-config';
import { wrapPassCode } from '../utils/shader-templates';
import { ShaderCompiler } from './shader-compiler';
import { TextureManager } from './texture-manager';

export interface FrameInputs {
	time: number;
	timeDelta: number;
	frame: number;
	mouse: [number, number, number, number];
}

interface Target {
	texture: WebGLTexture;
	framebuffer: WebGLFramebuffer;
}

interface Pass {
	config: PassConfig;
	program: WebGLProgram;
	uniforms: Partial<Record<string, WebGLUniformLocation>>;
	images: TextureManager;
	// Null for the Image pass, which draws to the canvas.
	target: Target | null;
	// Holds the previous frame of a pass that reads itself.
	previous: Target | null;
}

const UNIFORMS = ['iResolution', 'iTime', 'iTimeDelta', 'iFrame', 'iMouse', 'iDate',
	'iChannel0', 'iChannel1', 'iChannel2', 'iChannel3', 'iChannelResolution'];

/**
 * Buffers A to D and Image, drawn in the order they are written.
 * As in ErnstRenderer, a pass that reads itself gets its previous frame, and any other channel gets the
 * latest result, so a buffer written further down is one frame old. Buffers are canvas-sized RGBA32F.
 */
export class MultiPass {
	private passes: Pass[] = [];
	private quad: WebGLBuffer | null = null;
	private width = 0;
	private height = 0;

	constructor(private gl: WebGL2RenderingContext, private app: App) {}

	/** Throws an error that names the pass. Call destroy() afterwards in either case. */
	async load(configs: PassConfig[], sources: string[]): Promise<void> {
		const gl = this.gl;
		// Packed G-buffers need every bit, so there is no fallback to a smaller format.
		if (!gl.getExtension('EXT_color_buffer_float')) {
			throw new Error('Multi-pass shaders need 32-bit float render targets (EXT_color_buffer_float).');
		}
		this.quad = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

		const compiler = new ShaderCompiler(gl, true);
		configs.forEach((config, i) => {
			const result = compiler.compileProgram(wrapPassCode(sources[i], config.name === 'Image'));
			if (result.success === false) throw new Error(`${config.name}: ${result.error}`);
			const uniforms: Pass['uniforms'] = {};
			for (const name of UNIFORMS) {
				uniforms[name] = gl.getUniformLocation(result.program, name) ?? undefined;
			}
			this.passes.push({
				config, uniforms, program: result.program, images: new TextureManager(gl, this.app),
				target: null, previous: null,
			});
		});
		const pending: Promise<void>[] = [];
		for (const pass of this.passes) {
			pass.config.channels.forEach((channel, i) => {
				const image = channel?.image;
				if (image === undefined) return;
				pending.push(pass.images.loadTexture(i, image).then(loaded => {
					if (!loaded) throw new Error(`${pass.config.name}: cannot load iChannel${i}: ${image}`);
				}));
			});
		}
		await Promise.all(pending);
	}

	render(width: number, height: number, inputs: FrameInputs): void {
		const gl = this.gl;
		if (width !== this.width || height !== this.height) this.resize(width, height);
		gl.viewport(0, 0, width, height);

		for (const pass of this.passes) {
			// Swap before drawing, so the result stays in `target` for the passes that follow.
			if (pass.previous) [pass.target, pass.previous] = [pass.previous, pass.target];

			gl.bindFramebuffer(gl.FRAMEBUFFER, pass.target?.framebuffer ?? null);
			gl.useProgram(pass.program);
			gl.bindBuffer(gl.ARRAY_BUFFER, this.quad);
			const position = gl.getAttribLocation(pass.program, 'position');
			gl.enableVertexAttribArray(position);
			gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

			this.setInputs(pass, inputs);
			this.bindChannels(pass);
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		}
	}

	private setInputs(pass: Pass, inputs: FrameInputs): void {
		const gl = this.gl;
		const u = pass.uniforms;
		const now = new Date();
		// Uniform calls ignore a null location, which is what an unused uniform has.
		gl.uniform3f(u.iResolution ?? null, this.width, this.height, 1);
		gl.uniform1f(u.iTime ?? null, inputs.time);
		gl.uniform1f(u.iTimeDelta ?? null, inputs.timeDelta);
		gl.uniform1i(u.iFrame ?? null, inputs.frame);
		gl.uniform4f(u.iMouse ?? null, ...inputs.mouse);
		gl.uniform4f(u.iDate ?? null, now.getFullYear(), now.getMonth(), now.getDate(),
			now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds());
	}

	private bindChannels(pass: Pass): void {
		const gl = this.gl;
		const sizes: number[] = [];
		for (let i = 0; i < 4; i++) {
			const buffer = pass.config.channels[i]?.buffer;
			const source = this.passes.find(p => p.config.name === buffer);
			const target = source === pass ? pass.previous : source?.target;
			// Always rebind: a texture left over from another pass could be the one being drawn to.
			gl.activeTexture(gl.TEXTURE0 + i);
			gl.bindTexture(gl.TEXTURE_2D, target?.texture ?? null);
			gl.uniform1i(pass.uniforms[`iChannel${i}`] ?? null, i);
			sizes.push(...(target ? [this.width, this.height, 1] : pass.images.getTextureResolution(`iChannel${i}`)));
		}
		pass.images.bindTextures(pass.uniforms);
		gl.uniform3fv(pass.uniforms.iChannelResolution ?? null, sizes);
	}

	private resize(width: number, height: number): void {
		this.width = width;
		this.height = height;
		for (const pass of this.passes) {
			this.deleteTargets(pass);
			if (pass.config.name === 'Image') continue;
			pass.target = this.createTarget();
			if (pass.config.channels.some(channel => channel?.buffer === pass.config.name)) {
				pass.previous = this.createTarget();
			}
		}
	}

	// Texture storage starts at zero, so frame 0 reads black.
	private createTarget(): Target {
		const gl = this.gl;
		const texture = gl.createTexture();
		const framebuffer = gl.createFramebuffer();
		gl.bindTexture(gl.TEXTURE_2D, texture);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
		gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, this.width, this.height);
		gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
		if (!texture || !framebuffer || gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
			throw new Error(`Cannot create a ${this.width}x${this.height} RGBA32F buffer.`);
		}
		return { texture, framebuffer };
	}

	private deleteTargets(pass: Pass): void {
		for (const target of [pass.target, pass.previous]) {
			if (!target) continue;
			this.gl.deleteFramebuffer(target.framebuffer);
			this.gl.deleteTexture(target.texture);
		}
		pass.target = pass.previous = null;
	}

	/** Resolves when the GPU has finished what was submitted, without blocking the page. */
	async finish(): Promise<void> {
		const gl = this.gl;
		const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
		if (!sync) return;
		gl.flush();
		do {
			await new Promise(resolve => window.setTimeout(resolve));
		} while (!gl.isContextLost() && gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED);
		gl.deleteSync(sync);
	}

	destroy(): void {
		for (const pass of this.passes) {
			this.deleteTargets(pass);
			pass.images.destroy();
			this.gl.deleteProgram(pass.program);
		}
		this.passes = [];
		this.gl.deleteBuffer(this.quad);
		this.quad = null;
	}
}
