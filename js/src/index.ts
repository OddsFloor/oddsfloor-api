// The official client for the OddsFloor odds API. Docs: https://oddsfloorapi.com/api-docs
export { Client, DEFAULT_BASE_URL } from "./client.js";
export type {
  ClientOptions,
  DepthParams,
  EventOddsParams,
  EventsParams,
  ExtraParams,
  ExtraValue,
  HistoryParams,
  InjuriesParams,
  LiveParams,
  OddsChangesParams,
  OddsParams,
  ScoresParams,
  UptimeParams,
} from "./client.js";
export { OddsFloorError } from "./errors.js";
export { Board } from "./board.js";
export type { BoardGame } from "./board.js";
export { FeedStream } from "./stream.js";
export { VERSION } from "./version.js";
export type * from "./types.js";
