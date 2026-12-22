import { createContext, useContext } from "react";

/**
 * True while every Replenishment action is refused because the shop is over
 * its plan's limits (owner decision 4). The worksheet page provides it, and
 * its forms read it to disable what the server would refuse (R228-15).
 */
export const ChangesLockedContext = createContext(false);

export const useChangesLocked = (): boolean => useContext(ChangesLockedContext);
