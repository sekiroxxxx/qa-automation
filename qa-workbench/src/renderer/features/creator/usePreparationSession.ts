import { useEffect, useState } from "react";
import type { PreparationUse } from "../../../domain/automation/buildDraft";
import { lookupPreparationBinding } from "../automation/buildReferences";
import {
  pendingSessionOwner,
  type SessionOwner,
} from "../automation/SessionControls";
import { message } from "../automation/presentation";

export function usePreparationSession(
  activeUse: PreparationUse | undefined,
  hostId: string | undefined,
  enabled: boolean,
  visible: boolean,
  supportsRefs: boolean | undefined,
) {
  const [refresh, setRefresh] = useState(0);
  const [observedOwner, setObservedOwner] = useState<SessionOwner>();
  const [bindingNotice, setBindingNotice] = useState<{
    requestId: string;
    note: string;
    ended?: boolean;
  }>();
  useEffect(() => {
    let current = true;
    if (
      !enabled ||
      !visible ||
      !supportsRefs ||
      !activeUse ||
      !hostId ||
      activeUse.awaitingResult
    )
      return;
    const { requestId, targetItemId } = activeUse;
    setObservedOwner(undefined);
    void lookupPreparationBinding(window.qa, activeUse).then(
      (binding) => {
        if (!current) return;
        if (binding.status === "unbound") {
          setObservedOwner(undefined);
          setBindingNotice({
            requestId,
            note: "本次现场绑定已解除。",
            ended: true,
          });
          return;
        }
        const management = binding.status === "instance";
        setObservedOwner({
          sessionRef: management ? binding.instanceRef : binding.sessionRef,
          kind: management ? "instance" : "session",
          requestId,
          hostId,
        });
        setBindingNotice(undefined);
      },
      (error) => {
        if (!current) return;
        setObservedOwner(pendingSessionOwner(hostId, requestId, targetItemId));
        setBindingNotice({ requestId, note: message(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [
    enabled,
    refresh,
    activeUse?.targetItemId,
    activeUse?.bindingRev,
    visible,
    supportsRefs,
    activeUse?.requestId,
    activeUse?.awaitingResult,
    hostId,
  ]);

  const owner =
    activeUse &&
    !activeUse.awaitingResult &&
    observedOwner?.requestId === activeUse.requestId &&
    observedOwner.hostId === hostId
      ? observedOwner
      : undefined;
  return {
    owner,
    setObservedOwner,
    bindingNotice,
    setBindingNotice,
    check: () => setRefresh((n) => n + 1),
  };
}
