/**
 * Histogram bucket bounds for durations in seconds (the OpenTelemetry HTTP semantic conventions). The SDK
 * default bounds (0 to 10000) assume milliseconds: with seconds, every call would fall in the same bucket.
 */
export const DURATION_SECONDS_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];
