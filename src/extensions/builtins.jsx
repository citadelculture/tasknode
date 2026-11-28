import { lazy } from "react";
import { Brain, Landmark, MessageSquare, Users } from "lucide-react";

const HiveBrainView = lazy(() => import("../features/hive/HiveBrainView").then((module) => ({ default: module.HiveBrainView })));
const MemoryView = lazy(() => import("../features/memory/MemoryView").then((module) => ({ default: module.MemoryView })));
const MessagesView = lazy(() => import("../features/messages/MessagesView").then((module) => ({ default: module.MessagesView })));
const TeamView = lazy(() => import("../features/team/TeamView").then((module) => ({ default: module.TeamView })));
const HiveGroupChat = lazy(() => import("../features/hive/HiveGroupChat").then((module) => ({ default: module.HiveGroupChat })));
const HiveGovernanceView = lazy(() => import("../features/hive/HiveGovernanceView").then((module) => ({ default: module.HiveGovernanceView })));

export const builtInTaskNodeExtensions = Object.freeze([
  {
    id: "hive-chat", label: "Hive chat", icon: Users, component: HiveGroupChat, menu: "primary", requiresAuth: false,
    props: ({ accountId, walletSecret, onWalletUnlock, onOpenMessages, onLoginRequired, onHiveUnreadChange, navigateToView }) => ({
      accountId, walletSecret, onWalletUnlock, onOpenMessages, onLoginRequired, onUnreadChange: onHiveUnreadChange, navigateToView,
    }),
  },
  {
    id: "hive-governance", label: "Governance", icon: Landmark, component: HiveGovernanceView, group: "insight", order: 25, requiresAuth: false,
    props: ({ accountId, navigateToView, onLoginRequired }) => ({
      accountId, navigateToView, onLoginRequired,
    }),
  },
  {
    id: "messages",
    label: "Messages",
    icon: MessageSquare,
    component: MessagesView,
    group: "collaboration",
    order: 10,
    enabled: ({ runtimeConfig }) => Boolean(runtimeConfig?.collaboration?.messagesEnabled),
    props: ({ accountId, navigateToView, onWalletUnlock, walletSecret }) => ({
      accountId,
      onOpenProfile: () => navigateToView("profile"),
      onWalletUnlock,
      walletSecret,
      onOpenHiveChat: () => navigateToView("hive-chat"),
    }),
  },
  {
    id: "team",
    label: "Team",
    icon: Users,
    component: TeamView,
    group: "collaboration",
    order: 20,
    enabled: ({ runtimeConfig }) => Boolean(runtimeConfig?.collaboration?.teamEnabled),
    props: ({ accountId, onWalletUnlock, walletSecret }) => ({ accountId, onWalletUnlock, walletSecret }),
  },
  {
    id: "hive-brain",
    label: "Hive Brain",
    icon: Brain,
    component: HiveBrainView,
    group: "insight",
    order: 30,
    requiresAuth: false,
  },
  {
    id: "memory",
    label: "Memory",
    icon: MessageSquare,
    component: MemoryView,
    group: "insight",
    order: 40,
    props: ({ appState }) => ({ session: appState?.session }),
  },
]);
