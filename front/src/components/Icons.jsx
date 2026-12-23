import React from 'react'
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  AudioLines,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Clapperboard,
  ClipboardList,
  Clock,
  Cloud,
  Compass,
  Copy,
  Cpu,
  Download,
  Ellipsis,
  Eye,
  FileText,
  Film,
  Folder,
  FolderPlus,
  Globe,
  GraduationCap,
  History,
  Image,
  KeyRound,
  Link2,
  ListChecks,
  Lock,
  Maximize2,
  MessageSquare,
  Microscope,
  Network,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  QrCode,
  Rewind,
  RotateCw,
  ScanEye,
  Search,
  SearchCheck,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Square,
  SquareSlash,
  SunMoon,
  Terminal,
  TriangleAlert,
  Type,
  Upload,
  User,
  Waypoints,
  Workflow,
  X,
} from 'lucide-react'

const wrap = (LucideComponent, defaultStroke = 1.6) => ({ size = 16, strokeWidth = defaultStroke, ...rest }) => (
  <LucideComponent size={size} strokeWidth={strokeWidth} aria-hidden="true" {...rest} />
)

export const IconCheck = wrap(Check)
export const IconChevron = wrap(ChevronRight)
export const IconChevronDown = wrap(ChevronDown)
export const IconMore = wrap(Ellipsis)
export const IconPanel = ({ side = 'left', size = 16, strokeWidth = 1.6, ...rest }) => {
  const Component = side === 'left' ? PanelLeft : PanelRight
  return <Component size={size} strokeWidth={strokeWidth} aria-hidden="true" {...rest} />
}
export const IconUpload = wrap(Upload)
export const IconDownload = wrap(Download)
export const IconArrowRight = wrap(ArrowRight)
export const IconArrowLeft = wrap(ArrowLeft)
export const IconSend = wrap(ArrowUp)
export const IconLock = wrap(Lock)
export const IconRefresh = wrap(RotateCw)
export const IconExpand = wrap(Maximize2)
export const IconStop = wrap(Square)
export const IconClose = wrap(X)
export const IconAlert = wrap(TriangleAlert)
export const IconFilm = wrap(Film)
export const IconImage = wrap(Image)
export const IconLink = wrap(Link2)
export const IconHistory = wrap(History)
export const IconCopy = wrap(Copy)
export const IconPlus = wrap(Plus)
export const IconGlobe = wrap(Globe)
export const IconBook = wrap(BookOpen)
export const IconArrowDown = wrap(ArrowDown)
export const IconTheme = wrap(SunMoon)
export const IconTerminal = wrap(Terminal)
export const IconUser = wrap(User)
export const IconEye = wrap(Eye)
export const IconWave = wrap(AudioLines)
export const IconText = wrap(Type)
export const IconSearch = wrap(Search)
export const IconSparkle = wrap(Sparkles)
export const IconChat = wrap(MessageSquare)
export const IconCompass = wrap(Compass)
export const IconClock = wrap(Clock)
export const IconSettings = wrap(Settings)
export const IconFolder = wrap(Folder)
export const IconFolderPlus = wrap(FolderPlus)
export const IconEdit = wrap(Pencil)
export const IconCloud = wrap(Cloud)
export const IconCpu = wrap(Cpu)
export const IconKey = wrap(KeyRound)
export const IconListChecks = wrap(ListChecks)
export const IconShield = wrap(ShieldCheck)
export const IconHelpCircle = wrap(CircleHelp)
export const IconQrCode = wrap(QrCode)
export const IconPhone = wrap(Smartphone)
export const IconSwarm = wrap(Network)
export const IconSlashCommand = wrap(SquareSlash)
export const IconFileText = wrap(FileText)
export const IconWaypoints = wrap(Waypoints)
export const IconClipboardList = wrap(ClipboardList)
export const IconMicroscope = wrap(Microscope)
export const IconShieldAlert = wrap(ShieldAlert)
export const IconWorkflow = wrap(Workflow)
export const IconSearchCheck = wrap(SearchCheck)
export const IconGraduationCap = wrap(GraduationCap)
export const IconScanEye = wrap(ScanEye)
export const IconRewind = wrap(Rewind)
export const IconClapperboard = wrap(Clapperboard)

const COMMAND_ICONS = {
  'file-text': IconFileText,
  clock: IconClock,
  waypoints: IconWaypoints,
  'clipboard-list': IconClipboardList,
  microscope: IconMicroscope,
  'shield-alert': IconShieldAlert,
  workflow: IconWorkflow,
  'search-check': IconSearchCheck,
  'graduation-cap': IconGraduationCap,
  'scan-eye': IconScanEye,
  rewind: IconRewind,
  clapperboard: IconClapperboard,
}

export function CommandIcon({ name, size = 14, className = '', ...rest }) {
  const Component = COMMAND_ICONS[name] || IconSlashCommand
  const classes = ['command-icon', className].filter(Boolean).join(' ')
  return <Component size={size} className={classes} {...rest} />
}
