export const sourceClientModule = {
  id: "source-client",
  requires: ["client", "credential-security", "rpc", "server", "services", "shared"],
  provides: ["source-client"],
  publicEntrypoints: ["index.ts", "contract.ts"],
} as const;
