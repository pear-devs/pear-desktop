export default async function prompt(options = {}) {
  if (typeof window.__pearPrompt === 'function') {
    return window.__pearPrompt(options);
  }
  return null;
}
