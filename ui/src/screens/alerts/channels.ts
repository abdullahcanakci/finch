import type { ChannelView } from "../../api/types";
import type { Status } from "../../components/StatusChip";
import { capital, list } from "../../lib/format";
import { channelText } from "../../lib/labels";

export const channelStatus = (channel: ChannelView): Status => (!channel.enabled ? "off" : channel.available ? "on" : "setup");

export const channelName = (kind: string): string => capital(channelText(kind));

export const addressOf = (channel: ChannelView): string | null => (typeof channel.config.to === "string" ? channel.config.to : null);

/** What the Worker lacks, by the names a deployer knows. */
export const missingText = ({ missing }: Pick<ChannelView, "missing">): string => `The Worker is missing ${list(missing)}`;
