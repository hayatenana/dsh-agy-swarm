// Minimal stand-in for @deepseek-ai/dsh-llm in offline tests.
export function createUserMessage({ source, content }) { return { role: 'user', source, content } }
