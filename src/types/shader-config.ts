/** What an iChannel of one pass reads: another pass, or an image path in the vault. */
export interface ChannelSource {
	buffer?: string;
	image?: string;
}

export interface PassConfig {
	name: string;
	code: string;
	template?: string;
	channels: (ChannelSource | undefined)[];
}

export interface ShaderConfig {
	aspect: number;
	autoplay: boolean;
	hideCode: boolean;
	template?: string;
	iChannel0?: string;
	iChannel1?: string;
	iChannel2?: string;
	iChannel3?: string;
	buffer?: boolean;
	bufferChannel?: number;
	frames?: number;
	width?: number;
	height?: number;
	passes?: PassConfig[];
}