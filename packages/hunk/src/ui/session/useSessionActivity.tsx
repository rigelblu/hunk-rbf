import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { SessionActivity } from "./sessionActivity";

const ordinaryActivity = new SessionActivity();
const SessionActivityContext = createContext(ordinaryActivity);

/** Share one checkout's interaction authority across its mounted history and review surfaces. */
export function SessionActivityProvider({
  activity,
  children,
}: {
  activity: SessionActivity;
  children: ReactNode;
}) {
  return (
    <SessionActivityContext.Provider value={activity}>{children}</SessionActivityContext.Provider>
  );
}

/** Observe activity for rendering while keeping imperative admission checks synchronous. */
export function useSessionActivity() {
  const activity = useContext(SessionActivityContext);
  const phase = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  return { activity, phase };
}
