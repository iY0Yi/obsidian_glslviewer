import { Plugin, MarkdownPostProcessorContext, MarkdownRenderChild, setIcon } from 'obsidian';
interface PrismLanguageGrammar {
	[key: string]: unknown;
}

interface ObsidianPrism {
	highlight: (code: string, grammar: PrismLanguageGrammar, language: string) => string;
	languages: Record<string, PrismLanguageGrammar>;
}
import { GLSLViewerSettings, DEFAULT_SETTINGS } from './src/types/settings';
import { ChannelSource, ShaderConfig } from './src/types/shader-config';
import { wrapShaderCode } from './src/utils/shader-templates';
import { GLSLViewerSettingTab } from './src/settings/settings-tab';
import { GLSLRenderer } from './src/core/renderer';
import { ViewerContainer } from './src/ui/viewer-container';
import { ControlsManager } from './src/ui/controls';
import { ErrorDisplay } from './src/ui/error-display';
import { ThumbnailManager } from './src/utils/thumbnail-manager';
import { expandIncludes } from './src/utils/shader-includes';
import { passName, splitPasses, validatePasses } from './src/utils/passes';
import { TemplateManager } from './src/utils/template-manager';
import { registerGLSLViewerIcons } from './src/utils/icons';

class GLSLViewerChild extends MarkdownRenderChild {
	private renderer: GLSLRenderer | null = null;
	private lazyCleanup: (() => void) | null = null;

	constructor(
		private viewerContainer: ViewerContainer,
		private shaderCode: string,
		private config: ShaderConfig,
	) {
		super(viewerContainer.getContainer());
	}

	dependencies = new Set<string>();
	private timer?: number;
	private disposed = false;

	current(viewer: ViewerContainer): boolean {
		return !this.disposed && this.viewerContainer === viewer;
	}

	scheduleRefresh(refresh: (viewer: ViewerContainer) => void) {
		window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			if (this.disposed) return;
			this.registerLazyCleanup();
			this.setRenderer(null);
			// Keep the MarkdownRenderChild root stable and replace the canvas and controls.
			this.containerEl.empty();
			this.viewerContainer = new ViewerContainer(this.config, this.containerEl, true);
			refresh(this.viewerContainer);
		}, 180);
	}

	getShaderCode(): string {
		return this.shaderCode;
	}

	getConfig(): ShaderConfig {
		return this.config;
	}

	setRenderer(renderer: GLSLRenderer | null): void {
		// Skip if same renderer is being set again
		if (this.renderer === renderer) {
			return;
		}
		// Remove old renderer from child components if exists
		if (this.renderer) {
			this.removeChild(this.renderer);
		}
		this.renderer = renderer;
		// Add new renderer as child for automatic lifecycle management
		if (renderer) {
			this.addChild(renderer);
			// Explicitly load the component to ensure registerDomEvent works
			renderer.load();
		}
	}

	registerLazyCleanup(cleanup?: () => void): void {
		if (this.lazyCleanup) {
			this.lazyCleanup();
		}
		this.lazyCleanup = cleanup ?? null;
	}

	onunload(): void {
		this.disposed = true;
		window.clearTimeout(this.timer);
		if (this.lazyCleanup) {
			this.lazyCleanup();
			this.lazyCleanup = null;
		}
		// Renderer is automatically unloaded as child component
		this.renderer = null;
		this.containerEl.remove();
	}
}

export default class GLSLViewerPlugin extends Plugin {
	settings: GLSLViewerSettings;
	thumbnailManager: ThumbnailManager;
	templateManager: TemplateManager;
	private viewers = new Set<GLSLViewerChild>();

	async onload() {
		await this.loadSettings();
		registerGLSLViewerIcons();

		// Initialize managers
		const pluginDir = this.manifest.dir;
		this.thumbnailManager = new ThumbnailManager(this.app, this.settings, pluginDir);
		this.templateManager = new TemplateManager(this.app, this.settings, pluginDir);

		// Ensure templates directory exists
		await this.templateManager.ensureTemplatesDir();

		const vault = this.app.vault;
		this.registerEvent(vault.on('modify', file => this.refreshViewers(file.path)));
		this.registerEvent(vault.on('create', file => this.refreshViewers(file.path)));
		this.registerEvent(vault.on('delete', file => this.refreshViewers(file.path)));
		this.registerEvent(vault.on('rename', (file, oldPath) => {
			this.refreshViewers(oldPath);
			this.refreshViewers(file.path);
		}));
		this.addCommand({
			id: 'reload-shader-dependencies',
			name: 'Reload shader libraries and templates',
			callback: () => this.refreshViewers(),
		});

		// Add setting tab
		this.addSettingTab(new GLSLViewerSettingTab(this.app, this));

		// Process GLSL code blocks with @viewer directive
		this.registerMarkdownCodeBlockProcessor('glsl', (source, el, ctx) => {
			// Only process GLSL code blocks that have @viewer directive
			// Let other plugins (like Shiki highlighter) handle regular GLSL code blocks
			if (this.hasViewerDirective(source)) {
				// Check if we're in edit mode by looking at the document structure
				const isEditMode = this.isInEditMode(el);

				if (isEditMode) {
					this.processGLSLBlockEditMode(source, el, ctx);
				} else {
					this.processGLSLBlockReadingMode(source, el, ctx);
				}
			} else {
				// For GLSL blocks without @viewer directive, preserve the original structure
				// to maintain compatibility with CSS snippets and other plugins
				this.createNormalCodeBlock(source, el, ctx);
			}
		});
	}

	async loadSettings() {
		const storedSettings: unknown = await this.loadData();
		if (isPartialGLSLSettings(storedSettings)) {
			this.settings = {
				...DEFAULT_SETTINGS,
				...storedSettings,
			};
		} else {
			this.settings = { ...DEFAULT_SETTINGS };
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
		// Reinitialize managers with updated settings
		const pluginDir = this.manifest.dir;
		this.thumbnailManager = new ThumbnailManager(this.app, this.settings, pluginDir);
		this.templateManager = new TemplateManager(this.app, this.settings, pluginDir);
		// Ensure the new templates directory exists
		await this.templateManager.ensureTemplatesDir();
		this.refreshViewers();
	}

	/**
	 * Display thumbnail as background image in placeholder
	 */
	private async displayThumbnail(shaderCode: string, viewerContainer: ViewerContainer, config: ShaderConfig) {
		try {
			const dataUrl = await this.thumbnailManager.getThumbnailDataUrl(shaderCode, config);
			if (dataUrl) {
				// Use CSS variables instead of direct style manipulation
				viewerContainer.setThumbnail(dataUrl);
			}
		} catch {
			// Silent handling - thumbnails are optional
		}
	}

	private async loadTextures(glslRenderer: GLSLRenderer, config: ShaderConfig) {
		const texturePromises: Promise<boolean>[] = [];

		if (config.iChannel0) {
			texturePromises.push(glslRenderer.loadTexture(0, config.iChannel0));
		}
		if (config.iChannel1) {
			texturePromises.push(glslRenderer.loadTexture(1, config.iChannel1));
		}
		if (config.iChannel2) {
			texturePromises.push(glslRenderer.loadTexture(2, config.iChannel2));
		}
		if (config.iChannel3) {
			texturePromises.push(glslRenderer.loadTexture(3, config.iChannel3));
		}

		// Wait for all textures to load (non-blocking, fails silently)
		await Promise.all(texturePromises);
	}

	/**
	 * Read the whole block. In a multi-pass block, channels and templates before the first @pass apply to
	 * every pass unless the pass sets its own. Viewer settings such as @frames count wherever they are.
	 */
	private parseBlock(source: string): ShaderConfig {
		const config = this.parseShaderConfig(source);
		const split = splitPasses(source);
		if (!split) return config;
		const { template } = this.parseShaderConfig(split.common);
		for (const key of ['template', 'iChannel0', 'iChannel1', 'iChannel2', 'iChannel3'] as const) delete config[key];
		const common = this.extractShaderCode(split.common);
		config.passes = split.sections.map(section => {
			const name = passName(section.name) ?? section.name;
			const own = this.parseShaderConfig(section.source);
			const shared = this.parseChannels(split.common, name);
			return {
				name,
				code: common + '\n' + this.extractShaderCode(section.source),
				template: own.template ?? template,
				channels: this.parseChannels(section.source, name)
					.map((channel, i) => (channel === undefined ? shared[i] : channel) ?? undefined),
			};
		});
		return config;
	}

	// undefined: not written. null: "none", which clears a shared channel.
	private parseChannels(source: string, self: string): (ChannelSource | null | undefined)[] {
		return [0, 1, 2, 3].map(i => {
			const match = new RegExp(`^\\s*(?://|/\\*|\\*)?\\s*@iChannel${i}:([^\\n]*)$`, 'm').exec(source);
			if (!match) return undefined;
			const value = match[1].replace(/\*\/.*$/, '').trim();
			if (value.toLowerCase() === 'none') return null;
			const buffer = value.toLowerCase() === 'self' ? self : passName(value);
			return buffer ? { buffer } : { image: this.resolveTexturePath(value) };
		});
	}

	private parseShaderConfig(source: string): ShaderConfig {
		const config: ShaderConfig = {
			aspect: this.settings.defaultAspect,
			autoplay: this.settings.defaultAutoplay,
			hideCode: this.settings.defaultHideCode,
		};

		// Parse directives from single-line comments (//)
		const lines = source.split('\n');
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.startsWith('//')) {
				const comment = trimmed.substring(2).trim();
				this.parseDirective(comment, config);
			}
		}

		// Parse directives from multi-line comments (/* */)
		const multiLineCommentRegex = /\/\*[\s\S]*?\*\//g;
		let match;
		while ((match = multiLineCommentRegex.exec(source)) !== null) {
			const commentContent = match[0];

			// Remove /* and */ and process content
			const cleanContent = commentContent.replace(/^\/\*/, '').replace(/\*\/$/, '');
			const commentLines = cleanContent.split('\n');

			for (const commentLine of commentLines) {
				const trimmedComment = commentLine.trim();
				// Remove any leading * from comment lines
				const cleanDirective = trimmedComment.replace(/^\*\s*/, '');
				this.parseDirective(cleanDirective, config);
			}
		}

		return config;
	}

	/**
	 * Parse a single directive line and update config
	 */
	private parseDirective(directive: string, config: ShaderConfig) {
		if (directive.startsWith('@aspect:')) {
			const aspectValue = parseFloat(directive.substring(8).trim());
			if (!isNaN(aspectValue) && aspectValue > 0) {
				config.aspect = aspectValue;
			}
		} else if (directive.startsWith('@autoplay:')) {
			config.autoplay = directive.substring(10).trim() === 'true';
		} else if (directive.startsWith('@hideCode:')) {
			config.hideCode = directive.substring(10).trim() === 'true';
		} else if (directive.startsWith('@template:')) {
			config.template = directive.substring(10).trim();
		} else if (directive.startsWith('@iChannel0:')) {
			config.iChannel0 = this.resolveTexturePath(directive.substring(11).trim());
		} else if (directive.startsWith('@iChannel1:')) {
			config.iChannel1 = this.resolveTexturePath(directive.substring(11).trim());
		} else if (directive.startsWith('@iChannel2:')) {
			config.iChannel2 = this.resolveTexturePath(directive.substring(11).trim());
		} else if (directive.startsWith('@iChannel3:')) {
			config.iChannel3 = this.resolveTexturePath(directive.substring(11).trim());
		} else if (directive.startsWith('@buffer:')) {
			const bufVal = directive.substring(8).trim().toLowerCase();
			config.buffer = (bufVal === 'self' || bufVal === 'true' || bufVal === 'pingpong');
		} else if (directive.startsWith('@bufferChannel:')) {
			const chVal = parseInt(directive.substring(15).trim(), 10);
			if (!isNaN(chVal) && chVal >= 0 && chVal <= 3) {
				config.bufferChannel = chVal;
			}
		} else if (directive.startsWith('@frames:')) {
			const framesVal = parseInt(directive.substring(8).trim(), 10);
			if (!isNaN(framesVal) && framesVal >= 1) {
				config.frames = framesVal;
			}
		} else if (directive.startsWith('@width:')) {
			const wVal = parseInt(directive.substring(7).trim(), 10);
			if (!isNaN(wVal) && wVal >= 16) {
				config.width = wVal;
			}
		} else if (directive.startsWith('@height:')) {
			const hVal = parseInt(directive.substring(8).trim(), 10);
			if (!isNaN(hVal) && hVal >= 16) {
				config.height = hVal;
			}
		}
	}

	/**
 * Resolve texture path from shortcut key, texture folder, or return original path
 */
	private resolveTexturePath(pathOrKey: string): string {
		// 1. Check if it's a shortcut key first
		const shortcut = this.settings.textureShortcuts.find(s => s.key === pathOrKey);
		if (shortcut) {
			// Shortcuts are always relative to texture folder
			if (this.settings.textureFolder && this.settings.textureFolder.trim()) {
				return `${this.settings.textureFolder}/${shortcut.path}`;
			} else {
				return shortcut.path;
			}
		}

		// 2. If texture folder is set, use it as the base directory for texture paths
		if (this.settings.textureFolder && this.settings.textureFolder.trim()) {
			return `${this.settings.textureFolder}/${pathOrKey}`;
		}

		// 3. If no texture folder is set, treat as vault root relative path
		return pathOrKey;
	}

	private extractShaderCode(source: string): string {
		// First remove multi-line comments that contain directives
		let processedSource = source;

		const multiLineCommentRegex = /\/\*[\s\S]*?\*\//g;
		processedSource = processedSource.replace(multiLineCommentRegex, (match) => {
			const commentContent = match;
			const cleanContent = commentContent.replace(/^\/\*/, '').replace(/\*\/$/, '');

			// Check if this comment contains any directives
			const hasDirectives = cleanContent.split('\n').some(line => {
				const trimmed = line.trim().replace(/^\*\s*/, '');
				return trimmed.startsWith('@');
			});

			// If it contains directives, remove it; otherwise keep it
			return hasDirectives ? '' : match;
		});

		// Then filter out single-line comment directives
		const lines = processedSource.split('\n');
		const codeLines = lines.filter(line => {
			const trimmed = line.trim();
			const comment = trimmed.substring(2).trim();
			// Keep pass markers, which tell the reader where each pass starts.
			return !trimmed.startsWith('//') || !comment.startsWith('@') || comment.startsWith('@pass:');
		});

		return codeLines.join('\n');
	}

	private mountViewer(parent: HTMLElement, shader: string, config: ShaderConfig, ctx: MarkdownPostProcessorContext) {
		const viewer = new ViewerContainer(config, parent);
		const child = new GLSLViewerChild(viewer, shader, config);
		ctx.addChild(child);
		this.viewers.add(child);
		child.register(() => this.viewers.delete(child));
		void this.createGLSLViewer(viewer, shader, config, child);
	}

	private refreshViewers(path?: string) {
		for (const child of this.viewers) {
			if (path ? !child.dependencies.has(path) : !child.dependencies.size) continue;
			child.scheduleRefresh(viewer => {
				void this.createGLSLViewer(viewer, child.getShaderCode(), child.getConfig(), child);
			});
		}
	}

	// Keep the unexpanded shader for the editor and for subsequent play/stop cycles.
	// Returns one source for each pass, or a single source for ordinary blocks.
	private async prepareShader(shader: string, config: ShaderConfig, child: GLSLViewerChild): Promise<string[]> {
		const dependencies = new Set<string>();
		child.dependencies = dependencies;
		const expand = async (code: string, templateName?: string) => {
			if (templateName) {
				dependencies.add(this.templateManager.getTemplatePath(templateName));
				const template = await this.templateManager.loadAndApplyTemplate(templateName, code);
				if (template === null) throw new Error('Template not found: ' + templateName);
				code = template;
			}
			return expandIncludes(code, path => {
				dependencies.add(path);
				return this.app.vault.adapter.read(path);
			}, this.settings.libraryFolder);
		};
		if (!config.passes) return [await expand(shader, config.template)];

		if (config.buffer) throw new Error('Use "@iChannel0: self" in a pass instead of @buffer.');
		validatePasses(config.passes);
		const sources: string[] = [];
		for (const pass of config.passes) {
			try {
				sources.push(await expand(pass.code, pass.template));
			} catch (error) {
				throw new Error(`${pass.name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return sources;
	}

	private async createGLSLViewer(viewer: ViewerContainer, shader: string, config: ShaderConfig, child: GLSLViewerChild) {
		try {
			const sources = await this.prepareShader(shader, config, child);
			const processed = sources.join('\n');
			if (!child.current(viewer)) return;
			if (!config.autoplay && await this.thumbnailManager.thumbnailExists(processed, config)) {
				await this.displayThumbnail(processed, viewer, config);
				if (child.current(viewer)) this.setupLazyRenderer(viewer, shader, config, child);
				return;
			}

			const renderer = await this.loadRenderer(viewer, shader, config, child, sources);
			if (!renderer || !child.current(viewer)) return;
			if (!config.autoplay) {
				await this.generateThumbnailAndCleanup(processed, renderer, viewer, config, child);
				return;
			}

			new ControlsManager(
				viewer, renderer, config, shader,
				(vc, sc, cfg) => this.loadRenderer(vc, sc, cfg, child),
				r => { if (child.current(viewer)) child.setRenderer(r); }
			);
			renderer.play();
		} catch (error) {
			if (!child.current(viewer)) return;
			ErrorDisplay.createAndShow(viewer.getContainer(), String(error));
			child.setRenderer(null);
		}
	}

	private async loadRenderer(viewer: ViewerContainer, shader: string, config: ShaderConfig,
		child: GLSLViewerChild, prepared?: string[]): Promise<GLSLRenderer | null> {
		if (!child.current(viewer)) return null;
		const container = viewer.getContainer();
		try {
			const sources = prepared ?? await this.prepareShader(shader, config, child);
			if (!child.current(viewer)) return null;
			new ErrorDisplay(container).hide();
			const renderer = new GLSLRenderer(viewer.getCanvas(), this.app);
			child.setRenderer(renderer);
			renderer.onContextLost(() => {
				if (!child.current(viewer)) return;
				ErrorDisplay.createAndShow(container, 'WebGL context lost (GPU timeout). Try simplifying the shader.');
				child.setRenderer(null);
			});
			if (config.passes) {
				await renderer.loadPasses(config.passes, sources, config.frames);
			} else {
				const result = renderer.loadShader(wrapShaderCode(sources[0], renderer.isWebGL2));
				if (!result.success) throw new Error(result.error || 'Shader compilation failed!');
				if (config.buffer) renderer.enablePingPong(config.bufferChannel ?? 0);
				await this.loadTextures(renderer, config);
			}
			return child.current(viewer) && !renderer.getContextLost() ? renderer : null;
		} catch (error) {
			if (child.current(viewer)) {
				ErrorDisplay.createAndShow(container, String(error));
				child.setRenderer(null);
			}
			return null;
		}
	}

	/**
	 * Setup lazy renderer loading for thumbnail-only viewers
	 */
	private setupLazyRenderer(viewerContainer: ViewerContainer, shaderCode: string, config: ShaderConfig, child: GLSLViewerChild) {
		const playOverlay = viewerContainer.getPlayOverlay();
		if (playOverlay) {
			const lazyLoadHandler = () => {
				playOverlay.removeEventListener('click', lazyLoadHandler);
				child.registerLazyCleanup();

				viewerContainer.hidePlayOverlay();

				viewerContainer.hidePlaceholder();
				viewerContainer.showCanvas();

				const modifiedConfig = { ...config, autoplay: true };
				void this.createGLSLViewer(viewerContainer, shaderCode, modifiedConfig, child)
					.catch((error) => {
						console.error('Failed to create GLSL viewer during lazy load', error);
						child.setRenderer(null);
						viewerContainer.showPlaceholder();
						viewerContainer.hideCanvas();
						viewerContainer.showPlayOverlay();
						playOverlay.addEventListener('click', lazyLoadHandler);
						child.registerLazyCleanup(() => playOverlay.removeEventListener('click', lazyLoadHandler));
					});
			};

			playOverlay.addEventListener('click', lazyLoadHandler);
			child.registerLazyCleanup(() => playOverlay.removeEventListener('click', lazyLoadHandler));
		}
	}

	/**
	 * Quick check for @viewer directive
	 */
	private hasViewerDirective(source: string): boolean {
		// Check for @viewer in single-line comments (//)
		const lines = source.split('\n');
		for (const line of lines) {
			const trimmed = line.trim();
			if (trimmed.startsWith('//')) {
				const comment = trimmed.substring(2).trim();
				if (comment.startsWith('@viewer')) {
					return true;
				}
			}
		}

		// Check for @viewer in multi-line comments (/* */)
		const multiLineCommentRegex = /\/\*[\s\S]*?\*\//g;
		let match;
		while ((match = multiLineCommentRegex.exec(source)) !== null) {
			const commentContent = match[0];
			// Remove /* and */ and check content
			const cleanContent = commentContent.replace(/^\/\*/, '').replace(/\*\/$/, '');
			const commentLines = cleanContent.split('\n');

			for (const commentLine of commentLines) {
				const trimmedComment = commentLine.trim();
				if (trimmedComment.startsWith('@viewer')) {
					return true;
				}
			}
		}

		return false;
	}

	/**
	 * Check if we're currently in edit mode or reading mode
	 */
	private isInEditMode(el: HTMLElement): boolean {
		// Check if we're inside a CodeMirror editor (edit mode)
		let current: HTMLElement | null = el;
		let depth = 0;
		while (current && depth < 10) {
			if (current.classList.contains('cm-editor') ||
				current.classList.contains('CodeMirror') ||
				current.classList.contains('markdown-source-view') ||
				current.classList.contains('cm-content') ||
				current.classList.contains('workspace-leaf-content') && current.querySelector('.markdown-source-view')) {
				return true;
			}
			current = current.parentElement;
			depth++;
		}

		// Check if we're in reading view
		const readingView = el.closest('.markdown-reading-view') || el.closest('.markdown-preview-view');
		if (readingView) {
			return false;
		}

		// Check document-level classes for edit mode
		const hasEditingClass = document.querySelector('.workspace-leaf.mod-active .markdown-source-view');

		if (hasEditingClass) {
			return true;
		}

		// Default to reading mode
		return false;
	}

	/**
	 * Process GLSL blocks in reading mode (CodeBlockProcessor)
	 */
	private processGLSLBlockReadingMode(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) {
		el.setAttribute('data-glsl-processed', 'true');

		const config = this.parseBlock(source);
		const shaderCode = this.extractShaderCode(source);

		const parent = el.parentElement;
		if (!parent) {
			return;
		}

		// Create wrapper in place of the original <pre>
		const wrapper = document.createElement('div');
		wrapper.className = 'glsl-viewer-reading-wrapper';
		parent.insertBefore(wrapper, el);
		parent.removeChild(el);

		this.mountViewer(wrapper, shaderCode, config, ctx);

		if (!config.hideCode) {
			const codeBlockContainer = document.createElement('div');
			codeBlockContainer.className = 'glsl-clean-code-container glsl-reading-mode-code';

			const preElement = el;
			preElement.classList.add('glsl-code-with-viewer');

			const codeElement = preElement.querySelector('code');
			if (codeElement) {
				codeElement.textContent = shaderCode;
				codeElement.classList.add('glsl-code-with-viewer');
			} else {
				preElement.textContent = shaderCode;
			}

			codeBlockContainer.appendChild(preElement);

			// Add copy button to reading mode code block
			this.addCopyButton(codeBlockContainer, shaderCode);

			wrapper.appendChild(codeBlockContainer);
		}
	}

	/**
	 * Navigate to the code block in the editor (switch to source editing)
	 */
	private navigateToCodeBlock(el: HTMLElement, ctx: MarkdownPostProcessorContext) {
		const sectionInfo = ctx.getSectionInfo(el);
		if (sectionInfo) {
			const editor = this.app.workspace.activeEditor?.editor;
			if (editor) {
				editor.setCursor(sectionInfo.lineStart + 1, 0);
				editor.focus();
			}
		}
	}

	/**
	 * Add a copy button to a code block container
	 */
	private addCopyButton(parent: HTMLElement, textToCopy: string) {
		const copyButton = document.createElement('button');
		copyButton.className = 'copy-code-button';
		copyButton.setAttribute('aria-label', 'Copy');
		setIcon(copyButton, 'copy');

		copyButton.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			void navigator.clipboard.writeText(textToCopy)
				.then(() => {
					copyButton.setAttribute('aria-label', 'Copied!');
					copyButton.classList.add('is-copied');
					setTimeout(() => {
						copyButton.setAttribute('aria-label', 'Copy');
						copyButton.classList.remove('is-copied');
					}, 1000);
				})
				.catch(() => {
					copyButton.setAttribute('aria-label', 'Copy failed');
					setTimeout(() => {
						copyButton.setAttribute('aria-label', 'Copy');
					}, 1000);
				});
		});

		parent.appendChild(copyButton);
	}

	/**
	 * Process GLSL blocks in edit mode (CodeBlockProcessor)
	 */
	private processGLSLBlockEditMode(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) {
		el.setAttribute('data-glsl-processed', 'true');

		const config = this.parseBlock(source);
		const shaderCode = this.extractShaderCode(source);

		this.mountViewer(el, shaderCode, config, ctx);

		const cleanCode = shaderCode;
		const codeBlockContainer = document.createElement('div');
		codeBlockContainer.className = 'glsl-clean-code-container glsl-edit-mode-code';

		const preElement = document.createElement('pre');
		const codeElement = document.createElement('code');
		codeElement.className = 'language-glsl';
		codeElement.textContent = cleanCode;
		preElement.appendChild(codeElement);
		preElement.classList.add('glsl-code-with-viewer');
		codeBlockContainer.appendChild(preElement);

		// Click on code area to enter source editing (like native code blocks)
		codeBlockContainer.classList.add('glsl-code-clickable');
		codeBlockContainer.addEventListener('click', (e) => {
			// Don't navigate if clicking on copy button
			if ((e.target as HTMLElement).closest('.copy-code-button')) return;
			if ((e.target as HTMLElement).closest('.glsl-edit-code-button')) return;
			this.navigateToCodeBlock(el, ctx);
		});

		// Add copy button to code block
		this.addCopyButton(codeBlockContainer, cleanCode);


		el.appendChild(codeBlockContainer);

		const viewerContainerEl = el.querySelector('.glsl-viewer-container');
		if (viewerContainerEl) {
			viewerContainerEl.classList.add('glsl-viewer-edit-mode');
		}

		if (config.hideCode) {
			codeBlockContainer.classList.add('glsl-viewer-hidden');
		}
	}

	/**
	 * Recreate renderer after stop (callback for ControlsManager)
	 */
	/**
* Create normal code block for GLSL code without @viewer directive
* This function recreates the exact Obsidian reading mode code block structure
* to maintain compatibility with CSS snippets and other plugins (like Shiki highlighter).
*/
	private createNormalCodeBlock(source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) {
		// We must recreate the exact Obsidian reading mode code block structure
		// because registerMarkdownCodeBlockProcessor gives us complete control

		// Clear the element (this is necessary since we're taking full control)
		el.empty();

		// Add the outer container class that Obsidian uses
		el.addClass('el-pre');

		// Create the exact Obsidian reading mode structure
		const preElement = el.createEl('pre', {
			cls: 'language-glsl',
			attr: { tabindex: '0' }
		});

		const codeElement = preElement.createEl('code', {
			cls: 'language-glsl is-loaded',
			attr: { 'data-line': '0' }
		});

		// Set the code content as plain text initially
		codeElement.textContent = source;

		// Apply syntax highlighting using Prism after a short delay
		// Using secure DOM manipulation instead of innerHTML
		setTimeout(() => {
			try {
				// Check if Prism is available in the global scope with type safety
				if (typeof window !== 'undefined' && 'Prism' in window) {
					const prism = (window as { Prism?: ObsidianPrism }).Prism;
					if (prism && prism.highlight && prism.languages) {
						// Use GLSL language if available, fallback to C-like syntax for basic highlighting
						const language = prism.languages.glsl || prism.languages.c || prism.languages.clike;
						if (language) {
							// Get highlighted code from Prism
							const highlightedCode = prism.highlight(source, language, 'glsl');

							// Safely parse the highlighted HTML using DOMParser to avoid innerHTML security risks
							const parser = new DOMParser();
							const doc = parser.parseFromString(`<div>${highlightedCode}</div>`, 'text/html');
							const parsedDiv = doc.body.firstElementChild;

							if (parsedDiv) {
								// Clear the code element and append parsed nodes
								codeElement.empty();
								while (parsedDiv.firstChild) {
									codeElement.appendChild(parsedDiv.firstChild);
								}
							}
						}
					}
				}
			} catch (error) {
				// Silent fallback - keep plain text if highlighting fails
				console.debug('GLSL syntax highlighting failed:', error);
			}
		}, 100); // Short delay to ensure Prism has been initialized by Obsidian

		// Add copy button using shared helper
		this.addCopyButton(el, source);

		// In edit mode: click on code block to enter source editing (like native code blocks)
		if (this.isInEditMode(el)) {
			el.classList.add('glsl-code-clickable');
			el.addEventListener('click', (e) => {
				if ((e.target as HTMLElement).closest('.copy-code-button')) return;
				this.navigateToCodeBlock(el, ctx);
			});
		}

		// Add a class to distinguish from viewer blocks for CSS targeting
		preElement.addClass('glsl-standard-block');

		// Mark as processed
		el.setAttribute('data-glsl-processed', 'true');
	}

	private async generateThumbnailAndCleanup(processed: string, renderer: GLSLRenderer, viewer: ViewerContainer,
		config: ShaderConfig, child: GLSLViewerChild) {
		try {
			const image = config.passes ? await renderer.capturePasses() : (config.buffer || (config.frames && config.frames > 1))
				? await renderer.captureAccumulated(config.frames ?? 1, 0.92)
				: await renderer.captureAtTime(1.0);
			if (image && child.current(viewer) && await this.thumbnailManager.saveThumbnail(processed, image, config)) {
				await this.displayThumbnail(processed, viewer, config);
			}
		} catch {
			// A failed thumbnail must not block playing the shader.
		} finally {
			if (child.current(viewer)) {
				child.setRenderer(null);
				this.setupLazyRenderer(viewer, child.getShaderCode(), config, child);
			}
		}
	}
}









function isPartialGLSLSettings(value: unknown): value is Partial<GLSLViewerSettings> {
	return typeof value === 'object' && value !== null;
}
