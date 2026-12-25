// Run with node --test tests/shader-includes.cjs after npm run build.
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const { join } = require('node:path');

function load(code, obsidian = {}) {
	const mod = { exports: {} };
	new Function('module', 'exports', 'require', code)(mod, mod.exports, name => {
		assert.equal(name, 'obsidian');
		return obsidian;
	});
	return mod.exports;
}
const { expandIncludes } = load(buildSync({
	entryPoints: [join(__dirname, '../src/utils/shader-includes.ts')],
	bundle: true, write: false, format: 'cjs'
}).outputFiles[0].text);

test('plain shader and commented directives never read files', async () => {
	let count = 0;
	const read = async () => { count++; return ''; };
	const plain = 'void mainImage() {}\r\n// original';
	assert.equal(await expandIncludes(plain, read), plain);
	await expandIncludes('// #include "x.glsl"\n/*\n#include "y.glsl"\n*/', read);
	assert.equal(count, 0);
});

test('nested diamond, relative paths, BOM, CRLF, comments, one copy per expansion', async () => {
	const files = {
		'Lib/a/tree.glsl': '\uFEFF#include "../b/common.glslinc"\r\nTREE',
		'Lib/b/common.glslinc': 'COMMON',
		'Lib/fern.glsl': '#include "b/./common.glslinc"\nFERN'
	};
	const reads = [];
	const read = async p => { reads.push(p); return files[p]; };
	for (let i = 0; i < 2; i++) {
		const out = await expandIncludes(' # include "a/tree.glsl" // test\n#include "fern.glsl"', read, 'Lib');
		assert.deepEqual(out.match(/[A-Z]+/g), ['COMMON', 'TREE', 'FERN']);
	}
	assert.equal(reads.length, 6);
});

test('reject malformed, hidden, absolute and out-of-root paths before reading', async () => {
	let calls = 0;
	for (const p of ['../x.glsl','a/../../x.glsl','C:/x.glsl','/x.glsl','a\\b.glsl','.obsidian/a.glsl','a.md','a/.. /x.glsl','https://host/a.glsl']) {
		await assert.rejects(expandIncludes('#include "' + p + '"', async () => { calls++; return ''; }));
	}
	assert.equal(calls, 0);
	await assert.rejects(expandIncludes('#include <bad>', () => {}), /Shader:1/);
});

test('diagnostics for missing, cyclic, and too-deep includes', async () => {
	await assert.rejects(expandIncludes('#include "a.glsl"', async p => {
		if (p.endsWith('/a.glsl')) return 'A\n#include "b.glsl"';
		throw new Error();
	}), /a.glsl:2.*b.glsl/);
	await assert.rejects(expandIncludes('#include "a.glsl"', async () => '#include "./a.glsl"'), /circular include/);
	let n = 0;
	await assert.rejects(expandIncludes('#include "0.glsl"', async () => '#include "' + (++n) + '.glsl"'), /limit/);
	assert.equal(n, 32);
});

test('bundle prepares template + note before cache lookup and tracks missing dependencies', async () => {
	const Plugin = load(fs.readFileSync(join(__dirname, '../main.js'), 'utf8'), {
		Plugin: class {}, Component: class {}, PluginSettingTab: class {}, MarkdownRenderChild: class {},
		AbstractInputSuggest: class {}, normalizePath: x => x, addIcon() {}
	}).default;
	const files = {
		'Templates/t.glsl': '#include "common.glsl"\n@TEMPLATE_LINES',
		'Lib/common.glsl': 'BASE',
		'Lib/body.glsl': '#include "common.glsl"\nONE'
	};
	const plugin = new Plugin();
	const events = {};
	const adapter = {
		exists: async p => p === 'Templates' || Object.hasOwn(files, p),
		read: async p => { if (!(p in files)) throw new Error(); return files[p]; }
	};
	Object.assign(plugin, {
		app: { vault: { adapter, on(name, cb) { events[name] = cb; } } },
		manifest: { dir: '.obsidian/plugins/glsl-viewer' },
		loadData: async () => ({ templatesFolder: 'Templates', libraryFolder: 'Lib' }),
		registerEvent() {}, addSettingTab() {}, addCommand(c) { this.command = c; }, registerMarkdownCodeBlockProcessor() {}
	});
	await plugin.onload();
	const child = { current: () => true, scheduleRefresh() { this.refreshes++; }, refreshes: 0 };
	const cfg = { template: 't.glsl', autoplay: false, aspect: 1 };
	const code = '#include "body.glsl"';
	const lazy = [], cache = [];
	plugin.setupLazyRenderer = (v, shader) => lazy.push(shader);
	plugin.displayThumbnail = async () => {};
	plugin.thumbnailManager.thumbnailExists = async source => {
		cache.push(plugin.thumbnailManager.generateHash(source, cfg));
		assert.equal((source.match(/BASE/g) || []).length, 1);
		return true;
	};
	await plugin.createGLSLViewer({}, code, cfg, child);
	assert.deepEqual([...child.dependencies], Object.keys(files));
	plugin.viewers.add(child);
	events.modify({path: 'Other'});
	assert.equal(child.refreshes, 0);
	events.modify({path: 'Lib/common.glsl'});
	events.rename({path: 'Other'}, 'Lib/body.glsl');
	plugin.command.callback();
	assert.equal(child.refreshes, 3);
	files['Lib/common.glsl'] = 'BASE2';
	await plugin.createGLSLViewer({}, code, cfg, child);
	assert.notEqual(cache[0], cache[1]);
	assert.deepEqual(lazy, [code, code]);
	delete files['Lib/body.glsl'];
	await assert.rejects(plugin.prepareShader(code, cfg, child), /body.glsl/);
	events.create({path: 'Lib/body.glsl'});
	assert.equal(child.refreshes, 4);
});

