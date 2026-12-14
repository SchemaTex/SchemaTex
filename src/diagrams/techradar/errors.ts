export class TechRadarParseError extends Error {
  constructor(
    message: string,
    public line?: number,
    public column?: number,
    public source?: string,
  ) {
    super(line ? `Line ${line}: ${message}` : message);
    this.name = "TechRadarParseError";
  }
}
