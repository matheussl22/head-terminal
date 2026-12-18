// Barrel over lucide-react so swapping the icon set later touches one file.
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bell,
  ArrowUpFromLine,
  AudioLines,
  ChevronDown,
  ChevronRight,
  Command,
  Bird,
  Bot,
  Box,
  Check,
  CodeXml,
  Cpu,
  Ellipsis,
  Eye,
  ExternalLink,
  File,
  FileText,
  Film,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  Grid2x2,
  Grid3x3,
  HardDrive,
  History,
  Hourglass,
  Image,
  ImagePlus,
  Images,
  LockKeyhole,
  Maximize2,
  MemoryStick,
  MessageCircle,
  MessageSquarePlus,
  Mic,
  Moon,
  Smartphone,
  Minimize2,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  Pencil,
  PenLine,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Scan,
  SendHorizontal,
  Settings2,
  Shield,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquareDashed,
  SquareSplitHorizontal,
  SquareSplitVertical,
  SquareTerminal,
  Terminal,
  TriangleAlert,
  Trash2,
  Plug,
  Wrench,
  WrapText,
  X,
  AlarmClock,
  CirclePause,
  CirclePlay,
  Zap,
} from "lucide-react";

interface IconProps {
  className?: string;
  size?: number;
}

export function IconPencil({ className, size = 14 }: IconProps) {
  return <Pencil className={className} size={size} aria-hidden />;
}

export function IconClose({ className, size = 14 }: IconProps) {
  return <X className={className} size={size} aria-hidden />;
}

/** A session put to sleep to free memory. */
export function IconHibernate({ className, size = 14 }: IconProps) {
  return <Moon className={className} size={size} aria-hidden />;
}

export function IconBell({ className, size = 14 }: IconProps) {
  return <Bell className={className} size={size} aria-hidden />;
}

export function IconPhone({ className, size = 14 }: IconProps) {
  return <Smartphone className={className} size={size} aria-hidden />;
}

export function IconMic({ className, size = 14 }: IconProps) {
  return <Mic className={className} size={size} aria-hidden />;
}

export function IconMaximize({ className, size = 14 }: IconProps) {
  return <Maximize2 className={className} size={size} aria-hidden />;
}

export function IconMinimize({ className, size = 14 }: IconProps) {
  return <Minimize2 className={className} size={size} aria-hidden />;
}

/** Minimize a terminal into its session's dock (not the zoom's "restore"). */
export function IconMinimizeToDock({ className, size = 14 }: IconProps) {
  return <Minus className={className} size={size} aria-hidden />;
}

/** Bring a minimized terminal back up from the dock. */
export function IconRestoreFromDock({ className, size = 14 }: IconProps) {
  return <ArrowUpFromLine className={className} size={size} aria-hidden />;
}

export function IconCommand({ className, size = 14 }: IconProps) {
  return <Command className={className} size={size} aria-hidden />;
}

export function IconPlus({ className, size = 14 }: IconProps) {
  return <Plus className={className} size={size} aria-hidden />;
}

export function IconFolder({ className, size = 12 }: IconProps) {
  return <Folder className={className} size={size} strokeWidth={2} />;
}

export function IconGitBranch({ className, size = 12 }: IconProps) {
  return <GitBranch className={className} size={size} aria-hidden />;
}

export function IconSettings({ className, size = 14 }: IconProps) {
  return <Settings2 className={className} size={size} aria-hidden />;
}

export function IconActivity({ className, size = 14 }: IconProps) {
  return <Activity className={className} size={size} aria-hidden />;
}

export function IconCheck({ className, size = 14 }: IconProps) {
  return <Check className={className} size={size} aria-hidden />;
}

export function IconLock({ className, size = 14 }: IconProps) {
  return <LockKeyhole className={className} size={size} aria-hidden />;
}

/** Claude asks before running commands and editing files. */
export function IconShield({ className, size = 14 }: IconProps) {
  return <Shield className={className} size={size} aria-hidden />;
}

/** Claude with "permissão total" (bypassPermissions): it asks for nothing. */
export function IconShieldOff({ className, size = 14 }: IconProps) {
  return <ShieldOff className={className} size={size} aria-hidden />;
}

export function IconPlug({ className, size = 14 }: IconProps) {
  return <Plug className={className} size={size} aria-hidden />;
}

export function IconSliders({ className, size = 14 }: IconProps) {
  return <SlidersHorizontal className={className} size={size} aria-hidden />;
}

export function IconTrash({ className, size = 14 }: IconProps) {
  return <Trash2 className={className} size={size} aria-hidden />;
}

export function IconRefresh({ className, size = 14 }: IconProps) {
  return <RefreshCw className={className} size={size} aria-hidden />;
}

export function IconChevronDown({ className, size = 14 }: IconProps) {
  return <ChevronDown className={className} size={size} aria-hidden />;
}

/** The pane header's overflow menu: whatever doesn't fit inline. */
export function IconMore({ className, size = 14 }: IconProps) {
  return <Ellipsis className={className} size={size} aria-hidden />;
}

export function IconHistory({ className, size = 14 }: IconProps) {
  return <History className={className} size={size} aria-hidden />;
}

export function IconFolderOpen({ className, size = 14 }: IconProps) {
  return <FolderOpen className={className} size={size} aria-hidden />;
}

/** Restart that picks the conversation back up (vs. IconRefresh: a new one). */
export function IconRestartContinue({ className, size = 14 }: IconProps) {
  return <RotateCcw className={className} size={size} aria-hidden />;
}

/** Give every terminal of the session the same room. */
export function IconEqualize({ className, size = 14 }: IconProps) {
  return <Grid2x2 className={className} size={size} aria-hidden />;
}

export function IconSplitVertical({ className, size = 14 }: IconProps) {
  return <SquareSplitVertical className={className} size={size} aria-hidden />;
}

export function IconSplitHorizontal({ className, size = 14 }: IconProps) {
  return <SquareSplitHorizontal className={className} size={size} aria-hidden />;
}

export function IconSidebarCollapse({ className, size = 14 }: IconProps) {
  return <PanelLeftClose className={className} size={size} aria-hidden />;
}

export function IconSidebarExpand({ className, size = 14 }: IconProps) {
  return <PanelLeftOpen className={className} size={size} aria-hidden />;
}

export function IconCpu({ className, size = 14 }: IconProps) {
  return <Cpu className={className} size={size} aria-hidden />;
}

export function IconMemory({ className, size = 14 }: IconProps) {
  return <MemoryStick className={className} size={size} aria-hidden />;
}

export function IconDisk({ className, size = 14 }: IconProps) {
  return <HardDrive className={className} size={size} aria-hidden />;
}

// Logos oficiais (Cursor: simple-icons/CC0, OpenAI: lobehub/lobe-icons/MIT,
// Anthropic: simple-icons/CC0) embutidos como path fixo — não valia puxar a
// lib inteira (milhares de ícones) só por 3 marcas estáticas.
function BrandIcon({
  path,
  className,
  size = 16,
}: IconProps & { path: string }) {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden
    >
      <path d={path} />
    </svg>
  );
}

const CURSOR_PATH =
  "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23";

const ANTHROPIC_PATH =
  "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z";

const OPENAI_PATH =
  "M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z";

export function IconAgentCursor(props: IconProps) {
  return <BrandIcon path={CURSOR_PATH} {...props} />;
}

export function IconAgentClaude(props: IconProps) {
  return <BrandIcon path={ANTHROPIC_PATH} {...props} />;
}

export function IconAgentCodex(props: IconProps) {
  return <BrandIcon path={OPENAI_PATH} {...props} />;
}

export function IconAgentShell({ className, size = 16 }: IconProps) {
  return <Terminal className={className} size={size} aria-hidden />;
}

// Ollama ships no CC0/MIT mark, so the local-model agent gets a generic
// "runs on this machine" glyph instead of a borrowed logo.
export function IconAgentOllama({ className, size = 16 }: IconProps) {
  return <Cpu className={className} size={size} aria-hidden />;
}

export function IconAgentOrnith({ className, size = 16 }: IconProps) {
  return <Bird className={className} size={size} aria-hidden />;
}

export function IconAgentQwen({ className, size = 16 }: IconProps) {
  return <Bot className={className} size={size} aria-hidden />;
}

/** The Terminais side of the Terminais/Bots switch. */
export function IconTerminals({ className, size = 14 }: IconProps) {
  return <SquareTerminal className={className} size={size} aria-hidden />;
}

/** The Bots side of the switch, and a bot with no engine logo of its own. */
export function IconBot({ className, size = 14 }: IconProps) {
  return <Bot className={className} size={size} aria-hidden />;
}

export function IconImage({ className, size = 14 }: IconProps) {
  return <Image className={className} size={size} aria-hidden />;
}

export function IconAudio({ className, size = 14 }: IconProps) {
  return <AudioLines className={className} size={size} aria-hidden />;
}

export function IconFile({ className, size = 14 }: IconProps) {
  return <File className={className} size={size} aria-hidden />;
}

export function IconSend({ className, size = 14 }: IconProps) {
  return <SendHorizontal className={className} size={size} aria-hidden />;
}

/** Stop a running turn. */
export function IconStop({ className, size = 14 }: IconProps) {
  return <Square className={className} size={size} aria-hidden />;
}

export function IconSparkles({ className, size = 14 }: IconProps) {
  return <Sparkles className={className} size={size} aria-hidden />;
}

export function IconNewConversation({ className, size = 14 }: IconProps) {
  return <MessageSquarePlus className={className} size={size} aria-hidden />;
}

export function IconChevronRight({ className, size = 14 }: IconProps) {
  return <ChevronRight className={className} size={size} aria-hidden />;
}

export function IconWarning({ className, size = 14 }: IconProps) {
  return <TriangleAlert className={className} size={size} aria-hidden />;
}

/** The viewer dock, on the right of the window. */
export function IconViewer({ className, size = 14 }: IconProps) {
  return <PanelRight className={className} size={size} aria-hidden />;
}

/** A web page, in the viewer's browser. */
export function IconGlobe({ className, size = 14 }: IconProps) {
  return <Globe className={className} size={size} aria-hidden />;
}

export function IconArrowLeft({ className, size = 14 }: IconProps) {
  return <ArrowLeft className={className} size={size} aria-hidden />;
}

export function IconArrowRight({ className, size = 14 }: IconProps) {
  return <ArrowRight className={className} size={size} aria-hidden />;
}

/** Reload a page (vs. IconRefresh: start over). */
export function IconReload({ className, size = 14 }: IconProps) {
  return <RotateCw className={className} size={size} aria-hidden />;
}

export function IconExternal({ className, size = 14 }: IconProps) {
  return <ExternalLink className={className} size={size} aria-hidden />;
}

/** A page's DevTools. */
export function IconDevtools({ className, size = 14 }: IconProps) {
  return <CodeXml className={className} size={size} aria-hidden />;
}

export function IconModel({ className, size = 14 }: IconProps) {
  return <Box className={className} size={size} aria-hidden />;
}

export function IconVideo({ className, size = 14 }: IconProps) {
  return <Film className={className} size={size} aria-hidden />;
}

export function IconFileText({ className, size = 14 }: IconProps) {
  return <FileText className={className} size={size} aria-hidden />;
}

export function IconTexture({ className, size = 14 }: IconProps) {
  return <ImagePlus className={className} size={size} aria-hidden />;
}

export function IconWireframe({ className, size = 14 }: IconProps) {
  return <SquareDashed className={className} size={size} aria-hidden />;
}

export function IconGrid({ className, size = 14 }: IconProps) {
  return <Grid3x3 className={className} size={size} aria-hidden />;
}

/** Fit an image to the area. */
export function IconFit({ className, size = 14 }: IconProps) {
  return <Scan className={className} size={size} aria-hidden />;
}

export function IconWrapText({ className, size = 14 }: IconProps) {
  return <WrapText className={className} size={size} aria-hidden />;
}

/** "Arquivos do projeto": everything the bots made. */
export function IconGallery({ className, size = 14 }: IconProps) {
  return <Images className={className} size={size} aria-hidden />;
}

/** "Acompanhar": the viewer keeps up with the bot on screen. */
export function IconFollow({ className, size = 14 }: IconProps) {
  return <Eye className={className} size={size} aria-hidden />;
}

/** A bot thinking, and a stretch of thought in its log. */
export function IconThought({ className, size = 14 }: IconProps) {
  return <MessageCircle className={className} size={size} aria-hidden />;
}

/** A bot writing a file. */
export function IconWriting({ className, size = 14 }: IconProps) {
  return <PenLine className={className} size={size} aria-hidden />;
}

/** A command a bot runs, and its output. */
export function IconCommandLine({ className, size = 14 }: IconProps) {
  return <Terminal className={className} size={size} aria-hidden />;
}

/** A bot using some other tool. */
export function IconTool({ className, size = 14 }: IconProps) {
  return <Wrench className={className} size={size} aria-hidden />;
}

/** A bot waiting on others (a master following its team). */
export function IconWaiting({ className, size = 14 }: IconProps) {
  return <Hourglass className={className} size={size} aria-hidden />;
}

/** A routine: a bot's task on a schedule. */
export function IconRoutine({ className, size = 14 }: IconProps) {
  return <AlarmClock className={className} size={size} aria-hidden />;
}

export function IconPause({ className, size = 14 }: IconProps) {
  return <CirclePause className={className} size={size} aria-hidden />;
}

export function IconPlay({ className, size = 14 }: IconProps) {
  return <CirclePlay className={className} size={size} aria-hidden />;
}

/** A master's quick answer, written while its main line worked. */
export function IconQuick({ className, size = 14 }: IconProps) {
  return <Zap className={className} size={size} aria-hidden />;
}
