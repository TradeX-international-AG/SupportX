import type { ConnectorCapabilities, MessageChannel, ReconcileOutcome, ReplyOutcome, ReplyRequest, SyncResult } from "../../core/contracts.ts";

/**
 * Plugin "Live-Chat" (#764F): the chat window lives in SupportX itself, so there is no
 * remote provider. Visitor messages are stored when they arrive (packages/services/live-chat.ts);
 * an approved reply is "sent" by storing it for the window, which the dispatcher does
 * right after this accept (recordChatReply). Nothing leaves the server.
 */
export class LiveChatChannel implements MessageChannel {
  readonly kind = "live_chat";
  readonly capabilities: ConnectorCapabilities = { receive: "configured", reply: "configured", attachments: "not_implemented", pushNotifications: "not_implemented", sendReconciliation: "configured" };
  readonly ownAddresses: ReadonlyArray<string> = [];

  async sync(): Promise<SyncResult> {
    return { messages: [], removedExternalIds: [], cursors: {}, cursorReset: false };
  }

  async sendReply(request: ReplyRequest): Promise<ReplyOutcome> {
    if (request.newMail) return { state: "rejected", error: "Ein Chat kann keine neue Mail verschicken.", retryable: false };
    if (request.attachments?.length) return { state: "rejected", error: "Im Chat-Fenster können noch keine Dateien gezeigt werden; bitte ohne Anhang antworten.", retryable: false };
    return { state: "provider_accepted", externalMessageId: chatReplyId(request.outboxMarker) };
  }

  async reconcileReply(marker: string): Promise<ReconcileOutcome> {
    // The reply is stored by the dispatcher in the same step; a missing record means it never got that far.
    return { state: "unknown", error: `Chat-Antwort ${chatReplyId(marker)} nicht gespeichert.` };
  }

  async checkAccess(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "Das Chat-Fenster läuft in SupportX selbst; es gibt kein fremdes Konto zu prüfen." };
  }
}

export const chatReplyId = (outboxId: string) => `chat:reply:${outboxId}`;
