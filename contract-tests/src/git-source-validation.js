import { ApiError } from './api-error.js';

// Syntax only. The parser independently checks the knowledge-base allowlist.
export function validateSource(gitUrl, branch) {
  if (
    typeof gitUrl !== 'string' ||
    gitUrl.length > 1024 ||
    !/^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?\/[a-zA-Z0-9._/-]+$/.test(gitUrl) ||
    gitUrl
      .split('/')
      .slice(3)
      .some((p) => !p || p === '..' || p === '.')
  )
    throw new ApiError(400, 'Use an approved HTTPS Git URL without credentials');
  if (
    typeof branch !== 'string' ||
    branch.length > 200 ||
    !/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(branch) ||
    branch.includes('..') ||
    branch === 'HEAD' ||
    branch.split('/').some((p) => !p || p.startsWith('.') || p.endsWith('.') || p.endsWith('.lock'))
  )
    throw new ApiError(400, 'Invalid branch');
}
