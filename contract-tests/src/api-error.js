export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function identifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    throw new ApiError(400, 'Invalid identifier');
  }
  return value;
}
