// Non-inference extension tests don't need an installed Pi SDK. The optional
// runtime integration test uses the actual OpenAI adapter and auth resolver.
export const chatSdk = {
  envApiKeyAuth: (name) => ({ name }),
  openAICompletionsApi: () => ({}),
};
