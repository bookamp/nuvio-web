import { error, json } from "@sveltejs/kit";
import { m } from "#lib/i18n/index.js";
import { transcodeStore } from "#lib/server/transcode.js";
import type { RequestHandler } from "./$types";

export const DELETE: RequestHandler = ({ params, locals }) => {
	if (!locals.session) {
		error(401, m.error_download_sign_in());
	}
	transcodeStore.delete(params.id, locals.session.accountKey);
	return json({ ok: true });
};
