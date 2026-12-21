// Chrome's current API takes flat fields. The December draft separates discovery
// metadata from the executor. Portal exposes object answers without a per-tool
// output schema. The static publisher can supply a more specific schema.
export function resolveWebMcpHost(page = globalThis) {
  const manager = page.toolManager;
  if (typeof manager?.registerTool === "function") {
    return {
      registerTool({ name, execute, ...metadata }, options) {
        const naturalLanguageProperties = { outputSchema: { type: "object" }, ...metadata };
        return manager.registerTool({ name, execute, naturalLanguageProperties }, options);
      },
      waitForToolsUntil(ready) {
        try {
          manager.waitForToolsUntil?.(ready);
        } catch {
          // A late readiness hint must not interrupt registration or pagehide cleanup.
        }
      },
    };
  }
  const current = page.document?.modelContext ?? page.navigator?.modelContext;
  if (typeof current?.registerTool === "function") return current;
}

export function registrationHost(page, descriptors) {
  const host = resolveWebMcpHost(page);
  if (!host) return;
  return {
    registerTool({ name, execute, ...metadata }, options) {
      const { implementationId, outputSchema } = descriptors.find((tool) => tool.name === name);
      return host.registerTool(
        {
          name,
          ...metadata,
          outputSchema,
          async execute(input, context) {
            const answer = await execute(input, context);
            // Registration can cancel before the operation itself starts.
            return answer.operationId ? answer : { ...answer, operationId: implementationId };
          },
        },
        options,
      );
    },
    wait(promise) {
      host.waitForToolsUntil?.(promise);
    },
  };
}
