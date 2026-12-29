// Compatibility shim: the tool contracts are engine-owned
// (engine/tools.ts) so services and the core can use them without the MCP
// protocol layer. Everything below the MCP transport imports from here keeps
// working; new code outside MCP should import the engine module directly.
export * from '../engine/tools.js';
