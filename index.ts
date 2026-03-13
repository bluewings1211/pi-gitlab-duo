/**
 * GitLab Duo Provider Extension
 *
 * Provides access to GitLab Duo AI models (Claude and GPT) through GitLab's AI Gateway.
 * Delegates to pi-ai's built-in Anthropic and OpenAI streaming implementations.
 *
 * Usage:
 *   pi -e ./packages/coding-agent/examples/extensions/custom-provider-gitlab-duo
 *   # Then /login gitlab-duo, or set GITLAB_TOKEN=glpat-...
 *
 * Environment variables:
 *   GITLAB_TOKEN              — GitLab PAT (glpat-...) or OAuth access token
 *   GITLAB_URL                — GitLab instance URL (default: https://gitlab.com)
 *   GITLAB_AI_GATEWAY_URL     — AI Gateway URL (default: https://cloud.gitlab.com)
 *   GITLAB_NAMESPACE_ID       — Root namespace ID for model discovery (skips API lookup)
 *   GITLAB_PROXY              — Proxy for GitLab API calls (supports socks5h://, http://, https://)
 *   GITLAB_INSECURE_SSL       — Set to "1" to skip TLS verification for GitLab API calls
 */

import {
	type Api,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Model,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	type SimpleStreamOptions,
	streamSimpleAnthropic,
	streamSimpleOpenAIResponses,
} from "@mariozechner/pi-ai";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

// =============================================================================
// Constants
// =============================================================================

function stripTrailingSlash(url: string): string {
	return url.endsWith("/") ? url.slice(0, -1) : url;
}

const GITLAB_URL = stripTrailingSlash(process.env.GITLAB_URL ?? "https://gitlab.com");
const AI_GATEWAY_URL = stripTrailingSlash(process.env.GITLAB_AI_GATEWAY_URL ?? "https://cloud.gitlab.com");
const ANTHROPIC_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/anthropic/`;
const OPENAI_PROXY_URL = `${AI_GATEWAY_URL}/ai/v1/proxy/openai/v1`;

const BUNDLED_CLIENT_ID = "da4edff2e6ebd2bc3208611e2768bc1c1dd7be791dc5ff26ca34ca9ee44f7d4b";
const OAUTH_SCOPES = ["api"];
const REDIRECT_URI = "http://127.0.0.1:8080/callback";
const DIRECT_ACCESS_TTL = 25 * 60 * 1000;
const DISCOVER_TIMEOUT_MS = 10_000;

// =============================================================================
// Auth Helpers
// =============================================================================

/**
 * Build the auth header for GitLab API calls.
 *
 * Detection logic:
 * - Tokens containing "." are treated as OAuth/JWT → Authorization: Bearer
 * - Everything else (glpat-..., old-style PATs without prefix) → PRIVATE-TOKEN
 *
 * Old self-managed GitLab instances issue PATs without the glpat- prefix,
 * so we cannot rely on prefix detection alone.
 */
function buildGitLabAuthHeaders(token: string): Record<string, string> {
	if (token.includes(".")) {
		return { Authorization: `Bearer ${token}` };
	}
	return { "PRIVATE-TOKEN": token };
}

// =============================================================================
// Proxy — SOCKS5/HTTP(S) proxy for GitLab API calls only
// =============================================================================

// Module-level fetch wrapper; replaced by setupProxy() when HTTPS_PROXY is set.
// AI Gateway calls (via pi-ai's streamSimple*) are unaffected — they use global fetch.
let gitlabFetch: typeof fetch = fetch;

/**
 * Initialize proxy support if HTTPS_PROXY is configured.
 * Supports socks5(h):// and http(s):// proxy URLs.
 */
async function setupProxy(): Promise<void> {
	const proxyUrl = process.env.GITLAB_PROXY;
	if (!proxyUrl) return;

	const insecureSsl = process.env.GITLAB_INSECURE_SSL === "1";

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	let dispatcher: any;

	if (proxyUrl.startsWith("socks")) {
		const { SocksClient } = await import("socks");
		const { Agent, buildConnector } = await import("undici");

		const parsed = new URL(proxyUrl.replace(/^socks5h:/, "socks5:"));
		const defaultConnector = buildConnector({ rejectUnauthorized: !insecureSsl });

		dispatcher = new Agent({
			connect(opts: any, cb: any) {
				SocksClient.createConnection({
					proxy: {
						host: parsed.hostname,
						port: parseInt(parsed.port, 10),
						type: 5,
					},
					command: "connect",
					destination: {
						host: opts.hostname!,
						port: Number(opts.port) || 443,
					},
				})
					.then(({ socket }: any) => {
						defaultConnector({ ...opts, httpSocket: socket }, cb);
					})
					.catch((err: Error) => cb(err, null));
			},
		});
	} else {
		const { ProxyAgent } = await import("undici");
		dispatcher = new ProxyAgent({
			uri: proxyUrl,
			requestTls: { rejectUnauthorized: !insecureSsl },
		});
	}

	gitlabFetch = ((url: string | URL | Request, init?: RequestInit) =>
		fetch(url, { ...init, dispatcher } as any)) as typeof fetch;
}

// =============================================================================
// Models - exported for use by tests
// =============================================================================

type Backend = "anthropic" | "openai";

interface GitLabModel {
	id: string;
	name: string;
	backend: Backend;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	contextWindow: number;
	maxTokens: number;
	refs: string[];
}

export const FALLBACK_MODELS: GitLabModel[] = [
	// Anthropic
	{
		id: "claude-opus-4-6",
		name: "Claude Opus 4.6",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		contextWindow: 200000,
		maxTokens: 32000,
		refs: ["claude_opus_4_6_20260205", "claude_opus_4_6_vertex"],
	},
	{
		id: "claude-sonnet-4-6",
		name: "Claude Sonnet 4.6",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 16384,
		refs: ["claude_sonnet_4_6", "claude_sonnet_4_6_vertex"],
	},
	{
		id: "claude-sonnet-4-20250514",
		name: "Claude Sonnet 4",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 16384,
		refs: ["claude_sonnet_4_20250514", "claude_sonnet_4_20250514_vertex", "claude_sonnet_4_20250514_bedrock"],
	},
	{
		id: "claude-opus-4-5-20251101",
		name: "Claude Opus 4.5",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
		contextWindow: 200000,
		maxTokens: 32000,
		refs: ["claude_opus_4_5_20251101", "claude_opus_4_5_vertex"],
	},
	{
		id: "claude-sonnet-4-5-20250929",
		name: "Claude Sonnet 4.5",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200000,
		maxTokens: 16384,
		refs: ["claude_sonnet_4_5_20250929", "claude_sonnet_4_5_vertex"],
	},
	{
		id: "claude-haiku-4-5-20251001",
		name: "Claude Haiku 4.5",
		backend: "anthropic",
		baseUrl: ANTHROPIC_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 200000,
		maxTokens: 8192,
		refs: ["claude_haiku_4_5_20251001", "claude_haiku_4_5_vertex"],
	},
	// OpenAI (all use Responses API)
	{
		id: "gpt-5.2",
		name: "GPT-5.2",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_2"],
	},
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_4"],
	},
	{
		id: "gpt-5.1-2025-11-13",
		name: "GPT-5.1",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_1_2025_11_13", "gpt_5_1"],
	},
	{
		id: "gpt-5-mini-2025-08-07",
		name: "GPT-5 Mini",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0.15, output: 0.6, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_mini_2025_08_07", "gpt_5_mini"],
	},
	{
		id: "gpt-5.2-codex",
		name: "GPT-5.2 Codex",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_2_codex"],
	},
	{
		id: "gpt-5.3-codex",
		name: "GPT-5.3 Codex",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_3_codex"],
	},
	{
		id: "gpt-5-codex",
		name: "GPT-5 Codex",
		backend: "openai",
		baseUrl: OPENAI_PROXY_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		refs: ["gpt_5_codex"],
	},
];

/** @deprecated Use FALLBACK_MODELS instead */
export const MODELS = FALLBACK_MODELS;

// Build ref → model lookup from FALLBACK_MODELS
const REF_TO_MODEL = new Map<string, GitLabModel>();
for (const model of FALLBACK_MODELS) {
	for (const ref of model.refs) {
		REF_TO_MODEL.set(ref, model);
	}
}

// =============================================================================
// Dynamic Model Discovery
// =============================================================================

async function discoverModels(gitlabToken: string): Promise<GitLabModel[]> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), DISCOVER_TIMEOUT_MS);

	try {
		const namespaceId = await getNamespaceId(gitlabToken, controller.signal);
		const refs = await queryAvailableModels(gitlabToken, namespaceId, controller.signal);

		const seen = new Set<string>();
		const discovered: GitLabModel[] = [];
		for (const ref of refs) {
			const model = REF_TO_MODEL.get(ref);
			if (model && !seen.has(model.id)) {
				seen.add(model.id);
				discovered.push(model);
			}
		}

		if (discovered.length === 0) {
			throw new Error("No known models found from dynamic discovery");
		}

		return discovered;
	} finally {
		clearTimeout(timeout);
	}
}

async function getNamespaceId(token: string, signal: AbortSignal): Promise<string> {
	const envId = process.env.GITLAB_NAMESPACE_ID;
	if (envId) return envId;

	const response = await gitlabFetch(
		`${GITLAB_URL}/api/v4/groups?min_access_level=10&top_level_only=true&per_page=1`,
		{
			headers: buildGitLabAuthHeaders(token),
			signal,
		},
	);

	if (!response.ok) {
		throw new Error(`Failed to fetch groups: ${response.status}`);
	}

	const groups = (await response.json()) as { id: number }[];
	if (groups.length === 0) {
		throw new Error("No accessible groups found");
	}

	return String(groups[0].id);
}

async function queryAvailableModels(token: string, namespaceId: string, signal: AbortSignal): Promise<string[]> {
	const query = `query {
		aiChatAvailableModels(rootNamespaceId: "gid://gitlab/Group/${namespaceId}") {
			selectableModels { name ref }
		}
	}`;

	const response = await gitlabFetch(`${GITLAB_URL}/api/graphql`, {
		method: "POST",
		headers: {
			...buildGitLabAuthHeaders(token),
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ query }),
		signal,
	});

	if (!response.ok) {
		throw new Error(`GraphQL query failed: ${response.status}`);
	}

	const data = (await response.json()) as {
		data?: {
			aiChatAvailableModels?: {
				selectableModels?: { name: string; ref: string }[];
			};
		};
		errors?: { message: string }[];
	};

	if (data.errors?.length) {
		throw new Error(`GraphQL errors: ${data.errors.map((e) => e.message).join(", ")}`);
	}

	const selectableModels = data.data?.aiChatAvailableModels?.selectableModels;
	if (!selectableModels?.length) {
		throw new Error("No selectable models returned");
	}

	return selectableModels.map((m) => m.ref);
}

// =============================================================================
// Direct Access Token Cache
// =============================================================================

interface DirectAccessToken {
	token: string;
	headers: Record<string, string>;
	expiresAt: number;
}

let cachedDirectAccess: DirectAccessToken | null = null;

async function getDirectAccessToken(gitlabAccessToken: string): Promise<DirectAccessToken> {
	const now = Date.now();
	if (cachedDirectAccess && cachedDirectAccess.expiresAt > now) {
		return cachedDirectAccess;
	}

	const response = await gitlabFetch(`${GITLAB_URL}/api/v4/ai/third_party_agents/direct_access`, {
		method: "POST",
		headers: { ...buildGitLabAuthHeaders(gitlabAccessToken), "Content-Type": "application/json" },
		body: JSON.stringify({ feature_flags: { DuoAgentPlatformNext: true } }),
	});

	if (!response.ok) {
		const errorText = await response.text();
		if (response.status === 403) {
			throw new Error(
				`GitLab Duo access denied. Ensure GitLab Duo is enabled for your account. Error: ${errorText}`,
			);
		}
		throw new Error(`Failed to get direct access token: ${response.status} ${errorText}`);
	}

	const data = (await response.json()) as { token: string; headers: Record<string, string> };
	cachedDirectAccess = { token: data.token, headers: data.headers, expiresAt: now + DIRECT_ACCESS_TTL };
	return cachedDirectAccess;
}

function invalidateDirectAccessToken() {
	cachedDirectAccess = null;
}

// =============================================================================
// OAuth
// =============================================================================

async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
	const array = new Uint8Array(32);
	crypto.getRandomValues(array);
	const verifier = btoa(String.fromCharCode(...array))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = btoa(String.fromCharCode(...new Uint8Array(hash)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return { verifier, challenge };
}

async function loginGitLab(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const { verifier, challenge } = await generatePKCE();
	const authParams = new URLSearchParams({
		client_id: BUNDLED_CLIENT_ID,
		redirect_uri: REDIRECT_URI,
		response_type: "code",
		scope: OAUTH_SCOPES.join(" "),
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: crypto.randomUUID(),
	});

	callbacks.onAuth({ url: `${GITLAB_URL}/oauth/authorize?${authParams.toString()}` });
	const callbackUrl = await callbacks.onPrompt({ message: "Paste the callback URL:" });
	const code = new URL(callbackUrl).searchParams.get("code");
	if (!code) throw new Error("No authorization code found in callback URL");

	const tokenResponse = await gitlabFetch(`${GITLAB_URL}/oauth/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: BUNDLED_CLIENT_ID,
			grant_type: "authorization_code",
			code,
			code_verifier: verifier,
			redirect_uri: REDIRECT_URI,
		}).toString(),
	});

	if (!tokenResponse.ok) throw new Error(`Token exchange failed: ${await tokenResponse.text()}`);
	const data = (await tokenResponse.json()) as {
		access_token: string;
		refresh_token: string;
		expires_in: number;
		created_at: number;
	};
	invalidateDirectAccessToken();
	return {
		refresh: data.refresh_token,
		access: data.access_token,
		expires: (data.created_at + data.expires_in) * 1000 - 5 * 60 * 1000,
	};
}

async function refreshGitLabToken(credentials: OAuthCredentials): Promise<OAuthCredentials> {
	const response = await gitlabFetch(`${GITLAB_URL}/oauth/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: BUNDLED_CLIENT_ID,
			grant_type: "refresh_token",
			refresh_token: credentials.refresh,
		}).toString(),
	});
	if (!response.ok) throw new Error(`Token refresh failed: ${await response.text()}`);
	const data = (await response.json()) as {
		access_token: string;
		refresh_token: string;
		expires_in: number;
		created_at: number;
	};
	invalidateDirectAccessToken();
	return {
		refresh: data.refresh_token,
		access: data.access_token,
		expires: (data.created_at + data.expires_in) * 1000 - 5 * 60 * 1000,
	};
}

// =============================================================================
// Stream Function Factory
// =============================================================================

function createStreamGitLabDuo(modelMap: Map<string, GitLabModel>) {
	return function streamGitLabDuo(
		model: Model<Api>,
		context: Context,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();

		(async () => {
			try {
				const gitlabAccessToken = options?.apiKey;
				if (!gitlabAccessToken)
					throw new Error("No GitLab access token. Run /login gitlab-duo or set GITLAB_TOKEN");

				const cfg = modelMap.get(model.id);
				if (!cfg) throw new Error(`Unknown model: ${model.id}`);

				const directAccess = await getDirectAccessToken(gitlabAccessToken);
				const modelWithBaseUrl = { ...model, baseUrl: cfg.baseUrl };
				const headers = { ...directAccess.headers, Authorization: `Bearer ${directAccess.token}` };
				const streamOptions = { ...options, apiKey: "gitlab-duo", headers };

				const innerStream =
					cfg.backend === "anthropic"
						? streamSimpleAnthropic(modelWithBaseUrl as Model<"anthropic-messages">, context, streamOptions)
						: streamSimpleOpenAIResponses(
								modelWithBaseUrl as Model<"openai-responses">,
								context,
								streamOptions,
							);

				for await (const event of innerStream) stream.push(event);
				stream.end();
			} catch (error) {
				stream.push({
					type: "error",
					reason: "error",
					error: {
						role: "assistant",
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "error",
						errorMessage: error instanceof Error ? error.message : String(error),
						timestamp: Date.now(),
					},
				});
				stream.end();
			}
		})();

		return stream;
	};
}

/** @deprecated Use createStreamGitLabDuo instead */
export const streamGitLabDuo = createStreamGitLabDuo(new Map(FALLBACK_MODELS.map((m) => [m.id, m])));

// =============================================================================
// Extension Entry Point
// =============================================================================

function modelsToRegistration(models: GitLabModel[]) {
	return models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) => ({
		id,
		name,
		reasoning,
		input,
		cost,
		contextWindow,
		maxTokens,
	}));
}

export default async function (pi: ExtensionAPI) {
	await setupProxy();

	const token = process.env.GITLAB_TOKEN;

	let models = FALLBACK_MODELS;
	if (token) {
		try {
			models = await discoverModels(token);
		} catch {
			models = FALLBACK_MODELS;
		}
	}

	const modelMap = new Map(models.map((m) => [m.id, m]));

	pi.registerProvider("gitlab-duo", {
		baseUrl: AI_GATEWAY_URL,
		apiKey: "GITLAB_TOKEN",
		api: "gitlab-duo-api",
		models: modelsToRegistration(models),
		oauth: {
			name: "GitLab Duo",
			login: loginGitLab,
			refreshToken: refreshGitLabToken,
			getApiKey: (cred) => cred.access,
		},
		streamSimple: createStreamGitLabDuo(modelMap),
	});
}
