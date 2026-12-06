import { createAsyncThunk, createSlice, PayloadAction } from '@reduxjs/toolkit';
import { Toast } from '@capacitor/toast';
import { WalletConnectionManager, type PendingSignRequest } from '@wizardconnect/wallet';

import type { AppDispatch, RootState } from '../store';
import { logError } from '../../utils/errorHandling';
import WalletManager from '../../apis/WalletManager/WalletManager';
import { OptnWizardWalletAdapter } from '../../services/wizardconnect/OptnWizardWalletAdapter';
import {
  disconnectAllWizardConnections,
  disconnectWizardConnection,
  wizardConnectPair,
} from '../../redux/wizardconnect/thunks';
import { initialState, type ActiveWizardConnections } from '../../redux/wizardconnect/types';

let wizardManagerSingleton: WalletConnectionManager | null = null;
let wizardAdapterSingleton: OptnWizardWalletAdapter | null = null;
let wizardInitPromise: Promise<{
  manager: WalletConnectionManager | null;
  activeConnections: ActiveWizardConnections;
  walletId: number;
}> | null = null;
let wizardListenersBoundWalletId: number | null = null;
let wizardListenerCleanup: (() => void) | null = null;

export function registerWizardListeners(manager: WalletConnectionManager, dispatch: AppDispatch) {
  const onConnectionsChanged = () => {
    const connections = manager.getConnections();
    dispatch(setActiveConnections(connections));
    dispatch(
      clearPendingSignRequestForMissingConnections(Object.keys(connections))
    );
  };

  // A temporary relay disconnect or reconnect keeps a pending request: the dApp
  // resends the same sequence after reconnecting, and the manager drops that
  // replay as a duplicate. Clear only when the connection is removed.
  const onConnectionStatusChanged = () => {
    dispatch(setActiveConnections(manager.getConnections()));
  };

  const onPendingSignRequest = (request: PendingSignRequest) => {
    dispatch(setPendingSignRequest(request));
    dispatch(setActiveConnections(manager.getConnections()));
  };

  const onRemoteDisconnect = (connectionId: string) => {
    dispatch(clearPendingSignRequestForConnection(connectionId));
    dispatch(setActiveConnections(manager.getConnections()));
  };

  const onSignCancelled = (connectionId: string, sequence: number) => {
    dispatch(clearPendingSignRequestBySequence({ connectionId, sequence }));
  };

  manager.on('connectionsChanged', onConnectionsChanged);
  manager.on('connectionStatusChanged', onConnectionStatusChanged);
  manager.on('pendingSignRequest', onPendingSignRequest);
  manager.on('remoteDisconnect', onRemoteDisconnect);
  manager.on('signCancelled', onSignCancelled);

  return () => {
    manager.off('connectionsChanged', onConnectionsChanged);
    manager.off('connectionStatusChanged', onConnectionStatusChanged);
    manager.off('pendingSignRequest', onPendingSignRequest);
    manager.off('remoteDisconnect', onRemoteDisconnect);
    manager.off('signCancelled', onSignCancelled);
  };
}

export async function initializeWizardConnect(
  walletId: number,
  dispatch: AppDispatch
) {
  // A watch-only wallet cannot sign, and its row has no mnemonic for the
  // adapter to load. Skip the adapter entirely instead of throwing "Unable to
  // load wallet mnemonic for WizardConnect" on every open. syncWizardConnections
  // already treats a null manager as "no connections", so the watcher hooks
  // keep working without any per-wallet special-casing.
  const walletMetadata = await WalletManager().getWalletMetadata(walletId);
  if (!walletMetadata || walletMetadata.walletType === 'watch-only') {
    wizardListenerCleanup?.();
    wizardListenerCleanup = null;
    wizardManagerSingleton?.disconnectAll();
    wizardManagerSingleton = null;
    wizardAdapterSingleton = null;
    wizardListenersBoundWalletId = null;
    dispatch(clearWizardManager());
    return {
      manager: null,
      activeConnections: {},
      walletId,
    };
  }

  if (wizardManagerSingleton && wizardListenersBoundWalletId === walletId) {
    return {
      manager: wizardManagerSingleton,
      activeConnections: wizardManagerSingleton.getConnections(),
      walletId,
    };
  }

  if (wizardManagerSingleton) {
    // A retired manager may still finish an async disconnect. Detach it before
    // the replacement starts so its events cannot clear the new approval state.
    wizardListenerCleanup?.();
    wizardListenerCleanup = null;
    wizardManagerSingleton.disconnectAll();
    wizardManagerSingleton = null;
    wizardAdapterSingleton = null;
    wizardListenersBoundWalletId = null;
    // A manager without listeners is deaf. Clear it before the replacement
    // loads so a failed adapter creation leaves no manager, not a detached one.
    dispatch(clearWizardManager());
  }

  wizardAdapterSingleton = await OptnWizardWalletAdapter.create(walletId);
  wizardManagerSingleton = new WalletConnectionManager(wizardAdapterSingleton);
  wizardListenersBoundWalletId = walletId;
  wizardListenerCleanup = registerWizardListeners(wizardManagerSingleton, dispatch);

  return {
    manager: wizardManagerSingleton,
    activeConnections: wizardManagerSingleton.getConnections(),
    walletId,
  };
}

export const initWizardConnect = createAsyncThunk(
  'wizardconnect/init',
  async (walletId: number, { dispatch }) => {
    if (!wizardInitPromise) {
      wizardInitPromise = initializeWizardConnect(walletId, dispatch as AppDispatch).finally(() => {
        wizardInitPromise = null;
      });
    }
    return wizardInitPromise;
  }
);

export const respondToWizardConnectSignRequest = createAsyncThunk(
  'wizardconnect/respondToSignRequest',
  async (
    args: { connectionId: string; sequence: number; approve: boolean },
    { getState, dispatch }
  ) => {
    const state = getState() as RootState;
    const manager = state.wizardconnect.manager;
    const pending = state.wizardconnect.pendingSignRequest;
    if (!pending) {
      throw new Error('WizardConnect signing state is unavailable');
    }

    if (
      pending.connectionId !== args.connectionId ||
      pending.request.sequence !== args.sequence
    ) {
      throw new Error('WizardConnect signing request changed before response');
    }

    if (!args.approve) {
      // Close the dialog before delivery is attempted; a relay that is down
      // must not keep the wallet blocked on a best-effort rejection.
      dispatch(clearPendingSignRequest());
      if (manager) {
        void manager
          .sendSignError(
            args.connectionId,
            args.sequence,
            'User rejected transaction signing'
          )
          .catch((error) => {
            logError('wizardconnect.rejectSend.rejected', error);
          });
      }
      return { approved: false, connections: manager?.getConnections() ?? {} };
    }

    if (!manager || !wizardAdapterSingleton) {
      throw new Error('WizardConnect signing state is unavailable');
    }

    const result = await wizardAdapterSingleton.signTransaction(pending.request);
    await manager.sendSignResponse(
      args.connectionId,
      args.sequence,
      result.signedTransaction
    );
    return { approved: true, connections: manager.getConnections() };
  }
);

export const syncWizardConnections = createAsyncThunk(
  'wizardconnect/syncConnections',
  async (_, { getState, dispatch }) => {
    const state = getState() as RootState;
    const manager = state.wizardconnect.manager;
    const previousConnections = state.wizardconnect.activeConnections;
    if (!manager) return previousConnections ?? {};

    const nextConnections = manager.getConnections();
    const staleConnectionIds = Object.entries(previousConnections ?? {})
      .filter(([connectionId, connection]) => {
        const nextConnection = nextConnections[connectionId];
        const previousStatus = String(connection.status.status);
        if (!nextConnection) {
          return (
            previousStatus !== 'disconnected' &&
            previousStatus !== 'session_deleted'
          );
        }
        const nextStatus = String(nextConnection.status.status);
        return (
          (nextStatus === 'disconnected' || nextStatus === 'session_deleted') &&
          previousStatus !== nextStatus
        );
      })
      .map(([connectionId]) => connectionId);

    for (const connectionId of staleConnectionIds) {
      dispatch(clearPendingSignRequestForConnection(connectionId));
    }

    if (staleConnectionIds.length > 0) {
      await Toast.show({
        text: 'A WizardConnect session disconnected or expired on the dApp side.',
      });
    }

    return nextConnections;
  }
);

export const approveWizardSignRequest = createAsyncThunk(
  'wizardconnect/approveSignRequest',
  async (_, { dispatch, getState }) => {
    const state = getState() as RootState;
    const pending = state.wizardconnect.pendingSignRequest;
    if (!pending) throw new Error('No WizardConnect signing request pending');
    await dispatch(
      respondToWizardConnectSignRequest({
        connectionId: pending.connectionId,
        sequence: pending.request.sequence,
        approve: true,
      })
    ).unwrap();
    return true;
  }
);

export const rejectWizardSignRequest = createAsyncThunk(
  'wizardconnect/rejectSignRequest',
  async (_, { dispatch, getState }) => {
    const state = getState() as RootState;
    const pending = state.wizardconnect.pendingSignRequest;
    if (!pending) throw new Error('No WizardConnect signing request pending');
    await dispatch(
      respondToWizardConnectSignRequest({
        connectionId: pending.connectionId,
        sequence: pending.request.sequence,
        approve: false,
      })
    ).unwrap();
    return true;
  }
);

const wizardconnectSlice = createSlice({
  name: 'wizardconnect',
  initialState,
  reducers: {
    setActiveConnections: (
      state,
      action: PayloadAction<ActiveWizardConnections>
    ) => {
      state.activeConnections = action.payload;
    },
    setPendingSignRequest: (
      state,
      action: PayloadAction<PendingSignRequest>
    ) => {
      state.pendingSignRequest = action.payload as typeof state.pendingSignRequest;
    },
    clearWizardManager: (state) => {
      state.manager = null;
      state.activeConnections = {};
      state.pendingSignRequest = null;
      state.initializedWalletId = null;
    },
    clearPendingSignRequest: (state) => {
      state.pendingSignRequest = null;
    },
    clearPendingSignRequestForConnection: (
      state,
      action: PayloadAction<string>
    ) => {
      if (state.pendingSignRequest?.connectionId === action.payload) {
        state.pendingSignRequest = null;
      }
    },
    clearPendingSignRequestForMissingConnections: (
      state,
      action: PayloadAction<string[]>
    ) => {
      if (
        state.pendingSignRequest &&
        !action.payload.includes(state.pendingSignRequest.connectionId)
      ) {
        state.pendingSignRequest = null;
      }
    },
    clearPendingSignRequestBySequence: (
      state,
      action: PayloadAction<{ connectionId: string; sequence: number }>
    ) => {
      const pending = state.pendingSignRequest;
      if (
        pending?.connectionId === action.payload.connectionId &&
        pending.request.sequence === action.payload.sequence
      ) {
        state.pendingSignRequest = null;
      }
    },
  },
  extraReducers: (builder) => {
    builder.addCase(initWizardConnect.fulfilled, (state, action) => {
      state.manager = action.payload.manager;
      state.activeConnections = action.payload.activeConnections;
      state.initializedWalletId = action.payload.walletId;
    });
    builder.addCase(initWizardConnect.rejected, (_, action) => {
      logError('wizardconnect.init.rejected', action.error);
    });

    builder.addCase(wizardConnectPair.fulfilled, (state, action) => {
      state.activeConnections = action.payload.connections;
    });
    builder.addCase(wizardConnectPair.rejected, (_, action) => {
      logError('wizardconnect.pair.rejected', action.error);
    });

    builder.addCase(disconnectWizardConnection.fulfilled, (state, action) => {
      state.activeConnections = action.payload;
    });
    builder.addCase(disconnectWizardConnection.rejected, (_, action) => {
      logError('wizardconnect.disconnect.rejected', action.error);
    });

    builder.addCase(syncWizardConnections.fulfilled, (state, action) => {
      state.activeConnections = action.payload;
    });
    builder.addCase(syncWizardConnections.rejected, (_, action) => {
      logError('wizardconnect.sync.rejected', action.error);
    });

    builder.addCase(disconnectAllWizardConnections.fulfilled, (state, action) => {
      state.activeConnections = action.payload;
      state.pendingSignRequest = null;
    });
    builder.addCase(disconnectAllWizardConnections.rejected, (_, action) => {
      logError('wizardconnect.disconnectAll.rejected', action.error);
    });

    builder
      .addCase(respondToWizardConnectSignRequest.fulfilled, (state, action) => {
        state.pendingSignRequest = null;
        state.activeConnections = action.payload.connections;
      })
      .addCase(respondToWizardConnectSignRequest.rejected, (_, action) => {
        logError('wizardconnect.respond.rejected', action.error);
      });

    builder
      .addCase(approveWizardSignRequest.rejected, (_, action) => {
        logError('wizardconnect.approve.rejected', action.error);
      })
      .addCase(rejectWizardSignRequest.rejected, (_, action) => {
        logError('wizardconnect.reject.rejected', action.error);
      });
  },
});

export const {
  clearWizardManager,
  clearPendingSignRequest,
  clearPendingSignRequestBySequence,
  clearPendingSignRequestForConnection,
  clearPendingSignRequestForMissingConnections,
  setActiveConnections,
  setPendingSignRequest,
} = wizardconnectSlice.actions;

export {
  disconnectAllWizardConnections,
  disconnectWizardConnection,
  wizardConnectPair,
};

export default wizardconnectSlice.reducer;
