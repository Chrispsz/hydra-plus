import { getGamemodeAvailability } from "@main/helpers/is-gamemode-available";
import { registerEvent } from "../register-event";

registerEvent("getGamemodeAvailability", async () => {
  return getGamemodeAvailability();
});
