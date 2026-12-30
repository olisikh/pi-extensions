import type { Artwork } from "../lib/ansi-artwork.ts";
import { AUTOBOT_ARTWORK } from "./autobot.ts";
import { DECEPTICON_ARTWORK } from "./decepticon.ts";

export const ARTWORKS: Artwork[] = [AUTOBOT_ARTWORK, DECEPTICON_ARTWORK];

export function pickArtwork(): Artwork {
	const requested = process.env.PI_WELCOME_ARTWORK?.toLowerCase();
	const match = requested
		? ARTWORKS.find((artwork) => artwork.name.toLowerCase() === requested)
		: undefined;
	return match ?? ARTWORKS[Math.floor(Math.random() * ARTWORKS.length)];
}
