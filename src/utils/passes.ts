import { PassConfig } from '../types/shader-config';

const BUFFERS = ['BufferA', 'BufferB', 'BufferC', 'BufferD'];

export interface PassSection {
	name: string;
	source: string;
}

/** "Buffer A", "buffer_a" and "BufferA" are the same name. Returns null for anything else. */
export function passName(value: string): string | null {
	const key = value.toLowerCase().replace(/[\s_-]/g, '');
	return [...BUFFERS, 'Image'].find(name => name.toLowerCase() === key) ?? null;
}

/**
 * Split a block at each comment that holds "@pass:". The text before the first one is shared by every pass.
 * Returns null for ordinary single-pass blocks.
 */
export function splitPasses(source: string): { common: string; sections: PassSection[] } | null {
	const marks: { at: number; name: string }[] = [];
	const comments = /\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
	let match;
	while ((match = comments.exec(source)) !== null) {
		const lineStart = source.lastIndexOf('\n', match.index - 1) + 1;
		if (source.slice(lineStart, match.index).trim()) continue;
		const directive = /^(?:\/\/|\/\*|\s*\*)?[ \t]*@pass:(.*)$/m.exec(match[0]);
		if (directive) marks.push({ at: lineStart, name: directive[1].replace(/\*\/.*$/, '').trim() });
	}
	if (!marks.length) return null;
	return {
		common: source.slice(0, marks[0].at),
		sections: marks.map((mark, i) => ({
			name: mark.name,
			source: source.slice(mark.at, marks[i + 1]?.at),
		})),
	};
}

export function validatePasses(passes: PassConfig[]): void {
	const names = passes.map(pass => pass.name);
	for (const [i, name] of names.entries()) {
		if (!passName(name)) throw new Error(`Unknown pass "${name}". Use BufferA to BufferD or Image.`);
		if (names.indexOf(name) !== i) throw new Error(`Duplicate pass: ${name}`);
	}
	if (!names.includes('Image')) throw new Error('A multi-pass shader needs an Image pass.');
	for (const pass of passes) {
		for (const channel of pass.channels) {
			if (channel?.buffer === undefined) continue;
			if (channel.buffer === 'Image') throw new Error(`${pass.name}: the Image pass cannot be used as a channel.`);
			if (!names.includes(channel.buffer)) throw new Error(`${pass.name}: ${channel.buffer} is not defined.`);
		}
	}
}
