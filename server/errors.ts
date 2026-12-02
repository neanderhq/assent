export class AppError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export const missing = () => new AppError(404, "This item is unavailable in your workspace.");
export const conflict = (message: string) => new AppError(409, message);
