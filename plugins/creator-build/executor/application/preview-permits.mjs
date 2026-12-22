import { randomUUID } from 'node:crypto';

// The v1 lookup takes only two opaque IDs. Keep the route available even
// without a receipt. The prefix alone can never establish acceptance.
export function newPreviewId(chainId) {
    return chainId + '-' + randomUUID();
}

// Draft identity belongs to the caller. Legacy v1 requests without that
// identity can only supersede another preview of the very same request.
export function previewPermits() {
    const permits = new Map(), requests = new Map(), drafts = new Map();

    function retire(ticket) {
        if (!ticket) return;
        permits.delete(ticket.id);
        if (requests.get(ticket.requestId) === ticket) requests.delete(ticket.requestId);
    }

    function advance({ chainId, draftId, inputRev }, ticket) {
        if (draftId === undefined && inputRev === undefined) return;
        if (typeof draftId !== 'string' || !draftId.trim() || !Number.isSafeInteger(inputRev) || inputRev < 0)
            throw new Error('请提供有效的草稿编号和输入修订');
        const key = JSON.stringify([chainId, draftId]);
        const old = drafts.get(key);
        if (old && inputRev < old.inputRev) throw new Error('草稿已更新，请重新预览');
        retire(old?.ticket);
        drafts.set(key, { inputRev, ticket });
    }

    return {
        invalidateDraft(scope) { advance(scope); },
        begin({ requestId, chainId }, scope) {
            if (typeof requestId !== 'string' || !/^[a-z\d][\w.-]{0,199}$/i.test(requestId))
                throw new Error('需要有效的启动请求编号');
            const ticket = { requestId };
            advance({ ...scope, chainId }, ticket);
            retire(requests.get(requestId));
            requests.set(requestId, ticket);
            return ticket;
        },
        discard: retire,
        issue(ticket, plan, revision, references) {
            if (requests.get(ticket.requestId) !== ticket) throw new Error('已有更新的输入，请重新预览');
            ticket.id = plan.preview.id;
            permits.set(ticket.id, { ticket, plan, revision, references });
        },
        consume(id, requestId) {
            const permit = permits.get(id);
            if (!permit) throw new Error('预览已失效，请重新预览');
            if (requestId !== undefined && permit.plan.preview.requestId !== requestId) throw new Error('确认请求与原预览不匹配');
            retire(permit.ticket);
            return permit;
        },
        close() {
            permits.clear();
            requests.clear();
            drafts.clear();
        },
    };
}
