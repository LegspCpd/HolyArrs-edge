import type { LibraryFile } from "../stores/library";
import type { TitleMetadata, TitleView } from "../stores/titles";

/** A ladder step as a resolution number, for the grid's own labels. */
export function resolutionOf(step: string): number {
	if (step.startsWith("2160p")) return 2160;
	if (step.startsWith("1080p")) return 1080;
	if (step.startsWith("720p")) return 720;
	return 480;
}

export interface ViewInput {
	title: TitleView;
	metadata: (TitleMetadata & { matched_name: string; fetched_at?: string }) | null;
	files: LibraryFile[];
	posterUrl: string;
	backdropUrl: string;
}

/**
 * One title in the shape the Library grid reads. The grid draws a card from a
 * few fields and a badge from `slots`, so a file in the store becomes one slot
 * marked owned, and everything the metadata server knows rides along.
 */
export function titleView(input: ViewInput): Record<string, unknown> {
	const { title, metadata, files, posterUrl, backdropUrl } = input;
	const slots = files.map((file, index) => ({
		id: index + 1,
		version: "standard",
		version_id: 0,
		state: "in_library",
		state_label: "In library",
		file: {
			RelativePath: file.path,
			Size: file.size_bytes,
			Quality: { Quality: { Resolution: resolutionOf(file.step), Source: file.step } },
		},
	}));
	const ids: Record<string, string> = {};
	if (metadata) ids["tmdb"] = String(metadata.tmdb_id);
	if (title.imdb) ids["imdb"] = title.imdb;
	const size = files.reduce((sum, file) => sum + file.size_bytes, 0);
	return {
		id: title.id,
		kind: title.kind,
		name: title.name,
		year: title.year ?? undefined,
		overview: metadata?.overview ?? "",
		original_language: metadata?.language ?? "",
		ids,
		keep_up_to_date: true,
		why_added: "scan",
		release_gate: "off",
		gate_delay_days: 0,
		stage: slots.length > 0 ? "in_library" : "wanted",
		gate_open: true,
		gate_reason: "",
		folder_path: title.folder ?? "",
		artwork: posterUrl ? [posterUrl] : [],
		backdrop: backdropUrl || undefined,
		genres: metadata?.genres ? metadata.genres.split(",").filter(Boolean) : [],
		runtime_minutes: metadata?.runtime ?? undefined,
		score: metadata?.rating ?? undefined,
		votes: metadata?.votes ?? undefined,
		added_at: metadata?.fetched_at ?? undefined,
		size_bytes: size,
		versions: [],
		slots,
		asks: [],
	};
}
