// Minimal stand-in for the Host-provided @deepseek-ai/dsh-tools module in offline tests.
export function defineTool(definition) { return { ...definition } }
