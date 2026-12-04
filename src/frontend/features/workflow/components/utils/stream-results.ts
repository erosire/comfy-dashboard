// Dashboard re-export shim for the server_client_data stream-result helpers.
//
// The implementation now lives in @presource/comfy (src/node/stream-results.ts)
// because BOTH consumers need identical capture semantics:
//   - the browser dashboard's live stream viewer, and
//   - the server-side cloud-prompt background processor.
// Keeping a shim here preserves this module's public surface and every
// existing './stream-results' / './components/utils' import in the
// dashboard, without duplicating the implementation.
//
// See packages/presource/comfy/src/node/stream-results.ts for the protocol
// documentation (legacy `server_client_data` shape and chunked
// `server_client_data_chunk` assembly).

export {
    CLIENT_DATA_CHUNK_EVENT,
    CHUNK_TRANSFER_STALE_MS,
    createChunkAssembler,
    extractServerClientDataChunk,
    extractServerClientDataResults,
    streamResultFromClientDataFile
} from '@presource/comfy';

export type {
    ClientDataChunkAssembler,
    ClientDataChunkFrame,
    CompletedChunkFile,
    ExtractedStreamFile,
    StreamEventLike,
    StreamResultItem
} from '@presource/comfy';
