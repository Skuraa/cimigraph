// Compatibility path: project-local `.cimigraphrc` support now lives with the
// other repository configuration, so the engine and the services can load it
// without the command line. Command sources and tests still import it here.
export * from '../config/analyze-config.js';
