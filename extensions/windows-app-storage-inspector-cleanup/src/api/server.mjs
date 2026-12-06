import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { renderHtml } from "../ui/renderer.mjs";
import { assertWindowsPlatform, createWindowsOnlyError, isWindowsPlatform } from "../core/platform.mjs";

const MAX_BODY_BYTES = 1_048_576;
const GITHUB_MARK = readFileSync(new URL("../../assets/github-mark-16.svg", import.meta.url));

function sendJson(response, statusCode, value) {
    response.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
    });
    response.end(JSON.stringify(value));
}

const CLIENT_ERROR_MESSAGES = {
    "analyzer_unknown": "Select an available analyzer.",
    "cleanup_known_folders_unavailable": "Protected Windows folders could not be resolved. Cleanup cannot proceed safely.",
    "cleanup_protected_path_unavailable": "A protected path could not be checked. Cleanup cannot proceed safely.",
    "folder_explanation_empty": "No folder explanation was returned. Try requesting it again.",
    "folder_explanation_invalid": "The folder explanation was invalid. Try requesting it again.",
    "scan_roots_required": "Select at least one storage root to scan.",
    "analyzer_command_unknown": "Select an available analyzer command.",
    "analyzer_command_cancellation_failed": "The analyzer command could not be cancelled. Check its status before trying again.",
    "analyzer_command_cancellation_unavailable": "This analyzer command cannot be cancelled. Wait for it to finish.",
    "analyzer_command_confirmation_required": "Explicit confirmation is required before running this cleanup command.",
    "analyzer_command_running": "Wait for the active analyzer command to finish.",
    "analyzer_command_cancelled": "Analyzer command was cancelled.",
    "categorizer_input_invalid": "Provide valid categorizer fields within the allowed length.",
    "categorizer_path_invalid": "Categorizer path must be absolute and refer to a regular file or folder, without symbolic links or junctions.",
    "categorizer_path_not_allowed": "Categorizer path must be inside a scanned storage root",
    "categorizer_duplicate": "This path already has a custom categorizer",
    "categorizer_unknown": "Custom categorizer was not found",
    "categorizer_store_invalid": "The saved categorizers could not be loaded.",
    "cleanup_known_folders_invalid": "Known folder paths must be an array",
    "cleanup_selection_required": "Select at least one cleanup candidate",
    "cleanup_no_valid_candidates": "None of the selected files passed cleanup validation",
    "cleanup_confirmation_required": "Explicit cleanup confirmation is required",
    "cleanup_preview_expired": "Cleanup preview expired; create a new preview",
    "inspection_path_required": "A storage item path is required",
    "inspection_path_not_allowed": "The selected item must be inside a scanned storage root",
    "inspection_path_invalid": "The selected item must be a regular file or folder",
    "scan_results_unavailable": "Run a scan before requesting results or cleanup.",
    "cleanup_safety_input_invalid": "Select a cleanup safety setting to update",
    "cleanup_safety_scan_running": "Wait for the current scan to finish before changing cleanup safety",
    "cleanup_safety_acknowledgement_required": "Acknowledge the direct cleanup risk before enabling file removal",
    "scan_already_running": "Wait for the current scan to finish.",
    "cleanup_in_progress": "Wait for the active cleanup operation to finish before scanning",
    "scan_roots_unavailable": "No requested scan roots are available",
    "scan_not_running": "There is no running scan to cancel",
    "cleanup_safety_disabled": "Direct cleanup is disabled. Enable it in the Cleanup safety panel and acknowledge the risk before removing files.",
    "cleanup_source_invalid": "Cleanup source must be scan or analyzer",
    "cleanup_already_running": "Wait for the active cleanup operation to finish",
    "cleanup_preview_unknown": "Cleanup preview was not found; create a new preview",
    "cleanup_candidate_changed": "The selected item changed. Run a new scan and create a new preview.",
    "categorizer_limit_reached": "The custom categorizer limit has been reached. Remove one before adding another.",
    "categorizer_path_unavailable": "The categorizer path could not be accessed. Check that it exists and is readable.",
    "cleanup_root_changed": "The cleanup root changed. Run a new scan and create a new preview.",
    "cleanup_entry_type_changed": "The selected item type changed. Create a new preview.",
    "cleanup_path_not_allowed": "The selected path is outside approved scan roots.",
    "cleanup_path_protected": "The selected path is protected from cleanup.",
    "cleanup_path_analyzer_managed": "Use the custom analyzer for this managed path.",
    "cleanup_path_unavailable": "The cleanup candidate could not be accessed. Check permissions and create a new preview.",
    "cleanup_reparse_point_not_allowed": "Cleanup paths must not contain symbolic links or junctions.",
    "cleanup_selection_too_large": "Select fewer cleanup candidates and try again.",
    "cleanup_candidate_unknown": "A selected candidate was not found. Create a new preview.",
    "inspection_path_unavailable": "The selected item could not be accessed. Check that it exists and is readable.",
    "inspection_root_unavailable": "The scanned storage root could not be accessed. Run a new scan.",
    "scan_scope_invalid": "Select a supported scan scope.",
    "request_too_large": "Request body is too large.",
    "request_json_invalid": "Request body must contain valid JSON.",
    "windows_only": "Storage inspection is available on Windows only."
};

function sendError(response, error) {
    sendJson(response, error.statusCode ?? 400, {
        code: error.code ?? "storage_inspector_error",
        message: Object.hasOwn(CLIENT_ERROR_MESSAGES, error.code)
            ? CLIENT_ERROR_MESSAGES[error.code] : "Storage request could not be completed.",
    });
}

async function readJson(request) {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
            const error = new Error("Request body is too large");
            error.code = "request_too_large";
            error.statusCode = 413;
            throw error;
        }
        chunks.push(chunk);
    }
    if (chunks.length === 0) {
        return {};
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        const error = new Error("Request body must contain valid JSON");
        error.code = "request_json_invalid";
        throw error;
    }
}

function authorized(request, url, token) {
    return request.headers["x-storage-inspector-token"] === token || url.searchParams.get("token") === token;
}

export async function startCanvasServer(service, requestAgentInvestigation, cancelAgentInvestigation) {
    assertWindowsPlatform();
    const token = randomBytes(32).toString("hex");
    let expectedHost;
    const clients = new Set();
    const unsubscribe = service.subscribe((state) => {
        const payload = `data: ${JSON.stringify(state)}\n\n`;
        for (const client of clients) {
            client.write(payload);
        }
    });

    const server = createServer(async (request, response) => {
        if (!isWindowsPlatform()) {
            sendError(response, createWindowsOnlyError());
            return;
        }
        if (request.headers.host !== expectedHost) {
            sendJson(response, 403, { code: "request_forbidden", message: "Canvas request host is invalid" });
            return;
        }
        let url;
        try {
            url = new URL(request.url ?? "/", "http://127.0.0.1");
        } catch {
            sendJson(response, 400, { code: "request_invalid", message: "Canvas request URL is invalid" });
            return;
        }
        response.setHeader("content-security-policy", "default-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'");
        response.setHeader("referrer-policy", "no-referrer");

        if (request.method === "GET" && url.pathname === "/") {
            if (url.searchParams.get("token") !== token) {
                sendJson(response, 403, { code: "request_forbidden", message: "Canvas request token is missing or invalid" });
                return;
            }
            response.writeHead(200, {
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
            });
            response.end(renderHtml(token));
            return;
        }

        if (request.method === "GET" && url.pathname === "/assets/github-mark-16.svg") {
            response.writeHead(200, {
                "content-type": "image/svg+xml",
                "cache-control": "public, max-age=3600",
                "x-content-type-options": "nosniff",
            });
            response.end(GITHUB_MARK);
            return;
        }

        if (!authorized(request, url, token)) {
            sendJson(response, 403, { code: "request_forbidden", message: "Canvas request token is missing or invalid" });
            return;
        }

        try {
            if (request.method === "GET" && url.pathname === "/events") {
                response.writeHead(200, {
                    "content-type": "text/event-stream",
                    "cache-control": "no-store",
                    connection: "keep-alive",
                });
                clients.add(response);
                response.write(`data: ${JSON.stringify(service.getState())}\n\n`);
                request.on("close", () => clients.delete(response));
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/state") {
                sendJson(response, 200, service.getState());
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/results") {
                sendJson(response, 200, service.getResults());
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/categorizers") {
                sendJson(response, 200, await service.listCategorizers());
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/categorizers") {
                sendJson(response, 202, await service.addCategorizer(await readJson(request)));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/categorizers/remove") {
                const input = await readJson(request);
                sendJson(response, 202, await service.removeCategorizer(input.id));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/investigate") {
                const input = await readJson(request);
                sendJson(response, 200, await service.inspectStorageItem(input.path));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/investigate/request") {
                const input = await readJson(request);
                sendJson(response, 202, await requestAgentInvestigation(input.path));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/investigate/cancel") {
                await readJson(request);
                sendJson(response, 200, await cancelAgentInvestigation());
                return;
            }
            if (request.method === "GET" && url.pathname === "/api/analyzers") {
                sendJson(response, 200, service.listCustomAnalyzers());
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/analyzers/run") {
                const input = await readJson(request);
                sendJson(response, 200, await service.analyzeCustomAnalyzer(input.analyzerId));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/analyzers/command") {
                const input = await readJson(request);
                sendJson(response, 200, await service.executeAnalyzerCommand(
                    input.analyzerId,
                    input.commandId,
                    input.confirmed,
                ));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/analyzers/command/cancel") {
                sendJson(response, 200, service.cancelAnalyzerCommand());
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/safety") {
                sendJson(response, 200, await service.setCleanupSafety(await readJson(request)));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/scan") {
                sendJson(response, 202, await service.startScan(await readJson(request)));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/cancel") {
                await readJson(request);
                sendJson(response, 202, service.cancelScan());
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/cleanup/preview") {
                const input = await readJson(request);
                sendJson(response, 200, await service.previewCleanup(input));
                return;
            }
            if (request.method === "POST" && url.pathname === "/api/cleanup/execute") {
                const input = await readJson(request);
                sendJson(response, 200, await service.executeCleanup(input.previewId, input.confirmed));
                return;
            }
            sendJson(response, 404, { code: "route_not_found", message: "Canvas route not found" });
        } catch (error) {
            sendError(response, error);
        }
    });

    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    expectedHost = `127.0.0.1:${port}`;

    return {
        server,
        url: `http://127.0.0.1:${port}/?token=${token}`,
        async close() {
            unsubscribe();
            for (const client of clients) {
                client.end();
            }
            clients.clear();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
