// The host supplies Vault reads. Paths inside a library are always POSIX relative.
export const DEFAULT_LIBRARY = '_glslviewer/libraries';

function resolve(parent: string, request: string): string {
	if (!request || /^\/|[\\:]/.test(request) || Array.from(request).some(c => c.charCodeAt(0) < 32)) {
		throw new Error('Expected a relative path: ' + request);
	}
	const parts = parent ? parent.split('/').slice(0, -1) : [];
	for (const part of request.split('/')) {
		if (part === '.' || !part) continue;
		if (part === '..') {
			if (!parts.pop()) throw new Error('Path escapes the library: ' + request);
		} else {
			if (part.startsWith('.') || /[. ]$/.test(part)) {
				throw new Error('Invalid library path: ' + request);
			}
			parts.push(part);
		}
	}
	if (!parts.length) throw new Error('Empty library path: ' + request);
	return parts.join('/');
}

export async function expandIncludes(
	source: string,
	read: (path: string) => Promise<string>,
	library = DEFAULT_LIBRARY,
): Promise<string> {
	if (!/#\s*include\b/.test(source)) return source;
	const root = resolve('', library.trim() || DEFAULT_LIBRARY);
	const seen = new Set<string>();
	const stack: string[] = [];
	let size = 0;

	async function expand(text: string, parent: string): Promise<string> {
		if (!/#\s*include\b/.test(text)) return text;
		// Preserve line breaks, even when a block comment spans a directive.
		const lines = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
			token => token.replace(/[^\n]/g, ' ')).split('\n');
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (!/^\s*#\s*include\b/.test(line)) continue;
			const location = (parent || 'Shader') + ':' + (i + 1);
			const match = /^\s*#\s*include\s+"([^"]+)"\s*$/.exec(line);
			if (!match) throw new Error(location + ': expected #include "file.glsl"');
			let file: string;
			try {
				file = resolve(parent, match[1]);
			} catch (error) {
				throw new Error(location + ': ' + String(error));
			}
			if (!/\.(?:glsl(?:inc)?|frag)$/i.test(file)) {
				throw new Error(location + ': expected .glsl, .glslinc or .frag: ' + file);
			}
			if (stack.includes(file)) {
				throw new Error(location + ': circular include: ' + [...stack, file].join(' → '));
			}
			if (seen.has(file)) {
				lines[i] = '';
				continue;
			}
			if (stack.length >= 32 || seen.size >= 256) {
				throw new Error(location + ': include limit exceeded at ' + file);
			}
			const path = root + '/' + file;
			let contents: string;
			try {
				contents = await read(path);
			} catch {
				throw new Error(location + ': cannot read ' + path + ' (' + [...stack, file].join(' → ') + ')');
			}
			size += contents.length;
			if (size > 4 * 1024 * 1024) throw new Error('Included GLSL exceeds 4 Mi characters');
			seen.add(file);
			stack.push(file);
			lines[i] = await expand(contents.replace(/^\uFEFF/, ''), file);
			stack.pop();
		}
		return lines.join('\n');
	}
	return expand(source, '');
}
