import { json } from '../ops/response.js';
import {
  followSignal,
  methodNotAllowed,
  startCall,
  type ProtocolActor,
  type ProtocolContext,
  type ProtocolHandler,
  type ProtocolHandlerOptions,
} from './shared.js';

export interface ProtocolModel {
  id: string;
  owned_by: string;
  /** Epoch seconds; defaults to the time of the request. */
  created?: number;
}

export interface ModelsHandlerOptions<A extends ProtocolActor = ProtocolActor> extends ProtocolHandlerOptions<A> {
  /** The models the caller may use. */
  listModels: (context: ProtocolContext<A>) => readonly ProtocolModel[] | Promise<readonly ProtocolModel[]>;
}

/** `GET /api/v1/models` (OpenAI-compatible list). */
export function createModelsHandler<A extends ProtocolActor = ProtocolActor>(
  options: ModelsHandlerOptions<A>,
): ProtocolHandler {
  return async (request) => {
    if (request.method !== 'GET') return methodNotAllowed('GET');
    const call = startCall('models.list', request, options);
    const actor = await call.admit();
    if (actor instanceof Response) return actor;
    try {
      const models = await options.listModels({ actor, request, signal: followSignal(request.signal).signal });
      const now = Math.floor(Date.now() / 1000);
      await call.finish(true, 200);
      return json({
        object: 'list',
        data: models.map(({ id, owned_by, created }) => ({ id, object: 'model', created: created ?? now, owned_by })),
      });
    } catch (error) {
      return call.fail(error);
    }
  };
}
