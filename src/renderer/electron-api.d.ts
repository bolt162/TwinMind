/**
 * Global ambient declaration for `window.electronAPI`.
 *
 * The actual surface is defined in `src/ipc/bridge.preload.ts` and exposed via
 * `contextBridge.exposeInMainWorld('electronAPI', ...)`. Renderer code reads
 * it through `window.electronAPI`; this `.d.ts` makes TypeScript happy.
 */

import type { PushPayloads, RequestPayloads } from '@ipc/channels';

declare global {
  interface Window {
    readonly electronAPI: {
      readonly recording: {
        startDictation(): Promise<Record<string, never>>;
        stopDictation(): Promise<Record<string, never>>;
        startMeeting(input?: { title?: string }): Promise<{ sessionId: string }>;
        stopMeeting(input: { sessionId: string }): Promise<Record<string, never>>;
        dictationLimitDismiss(): Promise<Record<string, never>>;
        meetingLimitDismiss(): Promise<Record<string, never>>;
        resumeAccept(
          input: RequestPayloads['recording.resumeAccept']['input'],
        ): Promise<Record<string, never>>;
        resumeDecline(
          input: RequestPayloads['recording.resumeDecline']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly meeting: {
        accept(
          input: RequestPayloads['meeting.accept']['input'],
        ): Promise<Record<string, never>>;
        dismiss(
          input: RequestPayloads['meeting.dismiss']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly calendar: {
        join(
          input: RequestPayloads['calendar.reminderJoin']['input'],
        ): Promise<Record<string, never>>;
        dismiss(
          input: RequestPayloads['calendar.reminderDismiss']['input'],
        ): Promise<Record<string, never>>;
        refresh(): Promise<Record<string, never>>;
      };
      readonly permissions: {
        requestMic(): Promise<{ granted: boolean }>;
        requestAudioCapture(): Promise<{ granted: boolean }>;
        requestAccessibility(): Promise<{ granted: boolean }>;
        read(
          input: RequestPayloads['permissions.read']['input'],
        ): Promise<RequestPayloads['permissions.read']['output']>;
        openSystemSettings(
          input: RequestPayloads['permissions.openSystemSettings']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly settings: {
        get(): Promise<RequestPayloads['settings.get']['output']>;
        set(s: RequestPayloads['settings.set']['input']): Promise<Record<string, never>>;
      };
      readonly sessions: {
        list(input?: { limit?: number }): Promise<RequestPayloads['session.list']['output']>;
        get(input: { sessionId: string }): Promise<RequestPayloads['session.get']['output']>;
        delete(input: { sessionId: string }): Promise<RequestPayloads['session.delete']['output']>;
        retryFailed(
          input: { sessionId: string },
        ): Promise<RequestPayloads['session.retryFailed']['output']>;
        updateTitle(input: {
          sessionId: string;
          title: string | null;
        }): Promise<Record<string, never>>;
        retrySummary(input: { sessionId: string }): Promise<Record<string, never>>;
        openSummary(input: { sessionId: string }): Promise<Record<string, never>>;
      };
      readonly dictations: {
        list(input?: { limit?: number }): Promise<RequestPayloads['dictation.list']['output']>;
      };
      readonly diagnostic: {
        exportBundle(): Promise<{ path: string }>;
        meetingDetectionStatus(): Promise<
          RequestPayloads['diagnostic.meetingDetectionStatus']['output']
        >;
      };
      readonly data: {
        deleteEverything(): Promise<Record<string, never>>;
      };
      readonly hud: {
        beginDrag(): Promise<Record<string, never>>;
        dragMoveBy(
          input: RequestPayloads['hud.dragMoveBy']['input'],
        ): Promise<Record<string, never>>;
        endDrag(): Promise<Record<string, never>>;
        setMouseIgnore(
          input: RequestPayloads['hud.setMouseIgnore']['input'],
        ): Promise<Record<string, never>>;
        setVisualState(
          input: RequestPayloads['hud.setVisualState']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly hudVisibility: {
        get(): Promise<RequestPayloads['hud.visibilityGet']['output']>;
        set(
          input: RequestPayloads['hud.visibilitySet']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly main: {
        showSessionsTab(): Promise<Record<string, never>>;
        showSession(
          input: RequestPayloads['main.showSession']['input'],
        ): Promise<Record<string, never>>;
        showHome(): Promise<Record<string, never>>;
        openWebApp(): Promise<Record<string, never>>;
        openDiscord(): Promise<Record<string, never>>;
      };
      readonly analytics: {
        /**
         * Forward a UI analytics event to the main-side Amplitude client.
         * Fire-and-forget — callers should not await. Prefer the
         * `@/lib/analytics` `track()` wrapper, which swallows errors so
         * analytics can never throw into the UI.
         */
        track(
          input: RequestPayloads['analytics.track']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly hotkey: {
        captureBegin(): Promise<Record<string, never>>;
        captureEnd(): Promise<Record<string, never>>;
      };
      readonly recording_devices: {
        list(): Promise<RequestPayloads['recording.listInputDevices']['output']>;
        resumeFromDeviceLoss(
          input: RequestPayloads['recording.resumeFromDeviceLoss']['input'],
        ): Promise<Record<string, never>>;
      };
      readonly auth: {
        getState(): Promise<RequestPayloads['auth.getState']['output']>;
        signIn(): Promise<RequestPayloads['auth.signIn']['output']>;
        signOut(): Promise<Record<string, never>>;
        listUsers(): Promise<RequestPayloads['auth.listUsers']['output']>;
        cancelSignIn(): Promise<Record<string, never>>;
      };
      readonly storage: {
        importLegacy(): Promise<RequestPayloads['storage.importLegacy']['output']>;
      };
      readonly wizard: {
        getStatus(): Promise<RequestPayloads['wizard.getStatus']['output']>;
        complete(): Promise<Record<string, never>>;
      };
      readonly update: {
        getState(): Promise<RequestPayloads['update.getState']['output']>;
        checkNow(): Promise<Record<string, never>>;
        quitAndInstall(): Promise<RequestPayloads['update.quitAndInstall']['output']>;
      };
      readonly on: {
        recordingStateChanged(
          cb: (e: PushPayloads['recording_state_changed']) => void,
        ): () => void;
        transcriptSegmentAppended(
          cb: (e: PushPayloads['transcript_segment_appended']) => void,
        ): () => void;
        queueStatusChanged(
          cb: (e: PushPayloads['queue_status_changed']) => void,
        ): () => void;
        permissionStateChanged(
          cb: (e: PushPayloads['permission_state_changed']) => void,
        ): () => void;
        micActivityEvent(
          cb: (e: PushPayloads['mic_activity_event']) => void,
        ): () => void;
        notificationsState(
          cb: (e: PushPayloads['notifications_state']) => void,
        ): () => void;
        amplitudeSample(
          cb: (e: PushPayloads['amplitude_sample']) => void,
        ): () => void;
        transcriptionUiState(
          cb: (e: PushPayloads['transcription_ui_state']) => void,
        ): () => void;
        navigateTab(
          cb: (e: PushPayloads['navigate_tab']) => void,
        ): () => void;
        hotkeyChanged(
          cb: (e: PushPayloads['hotkey_changed']) => void,
        ): () => void;
        hotkeyCaptureKey(
          cb: (e: PushPayloads['hotkey_capture_key']) => void,
        ): () => void;
        authStateChanged(
          cb: (e: PushPayloads['auth_state_changed']) => void,
        ): () => void;
        micDeviceLost(
          cb: (e: PushPayloads['mic_device_lost']) => void,
        ): () => void;
        resumePrompt(
          cb: (e: PushPayloads['resume_prompt']) => void,
        ): () => void;
        summaryStateChanged(
          cb: (e: PushPayloads['summary_state_changed']) => void,
        ): () => void;
        hudEdgeAnchor(
          cb: (e: PushPayloads['hud_edge_anchor']) => void,
        ): () => void;
        micPermissionRequired(
          cb: (e: PushPayloads['mic_permission_required']) => void,
        ): () => void;
        accessibilityLost(
          cb: (e: PushPayloads['accessibility_lost']) => void,
        ): () => void;
        hudClipboardToast(
          cb: (e: PushPayloads['hud_clipboard_toast']) => void,
        ): () => void;
        updateStateChanged(
          cb: (e: PushPayloads['update_state_changed']) => void,
        ): () => void;
        hudVisibilityChanged(
          cb: (e: PushPayloads['hud_visibility_changed']) => void,
        ): () => void;
      };
    };
  }
}

export {};
