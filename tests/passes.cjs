// Run with node --test tests/passes.cjs after npm run build.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');

const mod = { exports: {} };
const obsidian = {
	Plugin: class {}, Component: class {}, PluginSettingTab: class {}, MarkdownRenderChild: class {},
	AbstractInputSuggest: class {}, normalizePath: x => x, addIcon() {}
};
new Function('module', 'exports', 'require', fs.readFileSync(join(__dirname, '../main.js'), 'utf8'))(
	mod, mod.exports, () => obsidian);

function plugin(files = {}) {
	const p = new mod.exports.default();
	p.settings = {
		defaultAspect: 0.5, defaultAutoplay: false, defaultHideCode: false,
		textureFolder: 'tex', textureShortcuts: [{ key: 'wood', path: 'w.png' }], libraryFolder: 'Lib'
	};
	p.app = { vault: { adapter: { read: async path => {
		if (!(path in files)) throw new Error();
		return files[path];
	} } } };
	p.templateManager = {
		getTemplatePath: name => 'T/' + name,
		loadAndApplyTemplate: async (name, code) => `TEMPLATE\n${code}`
	};
	return p;
}
const prepare = (p, source) => {
	const child = {};
	return p.prepareShader('', p.parseBlock(source), child).then(sources => ({ sources, child }));
};

test('ordinary blocks are not split', () => {
	const p = plugin();
	for (const source of ['// @viewer\nvoid mainImage() {}', 'int x; // @pass: Image', '// see @pass: Image']) {
		assert.equal(p.parseBlock(source).passes, undefined);
	}
});

test('shared code, channels and templates, with CRLF and both comment styles', async () => {
	const p = plugin({ 'Lib/a.glsl': 'SHARED' });
	const source = [
		'// @viewer', '// @frames: 3', '// @iChannel1: wood', '#include "a.glsl"',
		'/*', '@pass: buffer_d', '@iChannel0: self', '@template: t.glsl', '*/', 'CODE_D',
		'// @pass: Image', '// @iChannel0: Buffer D', '// @iChannel1: none', '// @width: 640', 'CODE_I'
	].join('\r\n');
	const config = p.parseBlock(source);
	assert.equal(config.frames, 3);
	assert.equal(config.width, 640);
	assert.equal(config.iChannel1, undefined);
	assert.deepEqual(config.passes.map(x => [x.name, x.template, x.channels]), [
		['BufferD', 't.glsl', [{ buffer: 'BufferD' }, { image: 'tex/w.png' }, undefined, undefined]],
		['Image', undefined, [{ buffer: 'BufferD' }, undefined, undefined, undefined]]
	]);
	const { sources, child } = await prepare(p, source);
	assert.match(sources[0], /^TEMPLATE[\s\S]*SHARED[\s\S]*CODE_D/);
	assert.doesNotMatch(sources[0], /CODE_I/);
	assert.match(sources[1], /SHARED[\s\S]*CODE_I/);
	assert.doesNotMatch(sources[1], /CODE_D/);
	assert.deepEqual([...child.dependencies], ['T/t.glsl', 'Lib/a.glsl']);
	assert.match(p.extractShaderCode(source), /@pass: Image/);
	assert.doesNotMatch(p.extractShaderCode(source), /@frames|@iChannel/);
});

test('mistakes are reported', async () => {
	const p = plugin();
	const cases = {
		'// @pass: BufferA\n': /needs an Image/,
		'// @pass: Foo\n// @pass: Image\n': /Unknown pass "Foo"/,
		'// @pass: Image\n// @pass: image\n': /Duplicate/,
		'// @pass: Image\n// @iChannel0: BufferB\n': /BufferB is not defined/,
		'// @pass: Image\n// @iChannel0: self\n': /cannot be used/,
		'// @buffer: self\n// @pass: Image\n': /instead of @buffer/,
		'// @pass: Image\n#include "x.glsl"\n': /^Error: Image: .*x\.glsl/
	};
	for (const [source, message] of Object.entries(cases)) await assert.rejects(prepare(p, source), message);
});
