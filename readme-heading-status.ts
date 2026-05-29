import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

async function getReadmeHeading(cwd: string): Promise<string | undefined> {
	const readmePath = join(cwd, "README.md");

	try {
		await access(readmePath, constants.F_OK);
	} catch {
		return undefined;
	}

	const content = await readFile(readmePath, "utf8");
	const match = content.match(/^#\s+(.+)$/m);
	return match?.[1]?.trim() || undefined;
}

async function updateStatus(ctx: ExtensionContext): Promise<void> {
	const heading = await getReadmeHeading(ctx.cwd);

	if (!heading) {
		ctx.ui.setStatus("readme-heading", undefined);
		return;
	}

	const theme = ctx.ui.theme;
	ctx.ui.setStatus("readme-heading", theme.fg("accent", heading));
}

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		await updateStatus(ctx);
	});
}
