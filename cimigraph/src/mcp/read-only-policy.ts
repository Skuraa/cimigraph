// Compatibility shim: the read-only tool policy is engine-owned
// (engine/read-only-policy.ts). The MCP layer enforces it; it does not own it.
export * from '../engine/read-only-policy.js';
