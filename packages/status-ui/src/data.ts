// The data layer without the page, for callers that only need the merged status (the in-app banner).
export { createFetchDataSource, sharedStatusStore, type StatusDataSource } from './dataSource';
export { useStatusData, type StatusData } from './useStatusData';
