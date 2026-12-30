export type Artwork = {
	name: string;
	pixels: string[];
};

function parseArtworkPixel(row: string, x: number): string | null {
	const start = x * 6;
	if (start + 6 > row.length) return null;
	const hex = row.slice(start, start + 6);
	if (hex === "------") return null;
	const r = Number.parseInt(hex.slice(0, 2), 16);
	const g = Number.parseInt(hex.slice(2, 4), 16);
	const b = Number.parseInt(hex.slice(4, 6), 16);
	return `${r};${g};${b}`;
}

const ARTWORK_LINE_CACHE = new Map<string, string[]>();

function buildArtworkLines(artwork: Artwork): string[] {
	const rows = artwork.pixels;
	const width = Math.max(...rows.map((row) => row.length)) / 6;
	const lines: string[] = [];

	for (let y = 0; y < rows.length; y += 2) {
		const top = rows[y] ?? "";
		const bottom = rows[y + 1] ?? "";
		let line = "";

		for (let x = 0; x < width; x++) {
			const topColor = parseArtworkPixel(top, x);
			const bottomColor = parseArtworkPixel(bottom, x);

			if (!topColor && !bottomColor) {
				line += " ";
			} else if (topColor && !bottomColor) {
				line += `\x1b[38;2;${topColor}m▀\x1b[0m`;
			} else if (!topColor && bottomColor) {
				line += `\x1b[38;2;${bottomColor}m▄\x1b[0m`;
			} else if (topColor === bottomColor) {
				line += `\x1b[38;2;${topColor}m█\x1b[0m`;
			} else {
				line += `\x1b[38;2;${topColor};48;2;${bottomColor}m▀\x1b[0m`;
			}
		}

		lines.push(line.replace(/ +$/u, ""));
	}

	return lines;
}

export function getArtworkLines(artwork: Artwork): string[] {
	const cached = ARTWORK_LINE_CACHE.get(artwork.name);
	if (cached) return cached;
	const lines = buildArtworkLines(artwork);
	ARTWORK_LINE_CACHE.set(artwork.name, lines);
	return lines;
}
