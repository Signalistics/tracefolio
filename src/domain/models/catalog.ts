// Domain rule: the cloud services a person may bring a key for, and the API styles a provider speaks.
// A personal key takes its address and style from here and from nowhere else.
import { isLocalNetworkHost } from "../hosts";

export const API_STYLES = ["openai-chat", "openai-responses", "anthropic"] as const;
export type ApiStyle = (typeof API_STYLES)[number];

export type CatalogEntry = { id: string; name: string; baseUrl: string; api: ApiStyle };

export const CATALOG: readonly CatalogEntry[] = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", api: "openai-chat" },
  { id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com", api: "anthropic" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", api: "openai-chat" },
  { id: "google", name: "Google", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", api: "openai-chat" },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", api: "openai-chat" },
  { id: "mistral", name: "Mistral", baseUrl: "https://api.mistral.ai/v1", api: "openai-chat" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", api: "openai-chat" },
  { id: "xai", name: "xAI", baseUrl: "https://api.x.ai/v1", api: "openai-chat" },
];

// Whether a request to this address leaves the local network, so a page can say a prompt is going to
// someone else's service. An address that cannot be read counts as remote.
export function isRemote(baseUrl: string): boolean {
  try {
    return !isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return true;
  }
}
