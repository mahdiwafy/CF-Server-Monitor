import { Trans } from "@lingui/react/macro"
import { getPagePath } from "@nanostores/router"
import {
	BellIcon,
	ContainerIcon,
	DatabaseBackupIcon,
	LogOutIcon,
	LogsIcon,
	MenuIcon,
	NetworkIcon,
	PlusIcon,
	SearchIcon,
	ServerIcon,
	SettingsIcon,
	UserIcon,
	UsersIcon,
} from "lucide-react"
import { useStore } from "@nanostores/react"
import { lazy, Suspense, useState } from "react"
import { Button, buttonVariants } from "@/components/ui/button"
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { isAdmin, isReadOnlyUser, logOut, pb } from "@/lib/api"
import { $hasProxmox } from "@/lib/stores"
import { cn, runOnce } from "@/lib/utils"
import { AddSystemDialog } from "./add-system"
import { Logo } from "./logo"
import { ModeToggle } from "./mode-toggle"
import { $router, basePath, Link, prependBasePath } from "./router"
import { ProxmoxIcon } from "./ui/icons"

const CommandPalette = lazy(() => import("./command-palette"))

const isMac = navigator.platform.toUpperCase().indexOf("MAC") >= 0

export default function Navbar() {
	const [addSystemDialogOpen, setAddSystemDialogOpen] = useState(false)
	const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)

	const AdminLinks = AdminDropdownGroup()
	const hasProxmox = useStore($hasProxmox)
	const page = useStore($router)
	// One primary navigation model, shared by desktop navbar and mobile
	// bottom bar: same order, same labels, active page always highlighted.
	const settingsName = (page as any)?.params?.name
	const navItems = [
		{ key: "systems", href: basePath || "/", label: "Systems", Icon: ServerIcon, active: page?.route === "home" || page?.route === "system" },
		{ key: "containers", href: getPagePath($router, "containers"), label: "Containers", Icon: ContainerIcon, active: page?.route === "containers" },
		...(hasProxmox ? [{ key: "proxmox", href: getPagePath($router, "proxmox"), label: "Proxmox", Icon: ProxmoxIcon, active: page?.route === "proxmox" }] : []),
		{ key: "monitors", href: getPagePath($router, "monitors"), label: "Monitors", Icon: NetworkIcon, active: page?.route === "monitors" },
		{ key: "alerts", href: getPagePath($router, "settings", { name: "alert-history" }), label: "Alerts", Icon: BellIcon, active: page?.route === "settings" && settingsName === "alert-history" },
		{ key: "settings", href: getPagePath($router, "settings", { name: "general" }), label: "Settings", Icon: SettingsIcon, active: page?.route === "settings" && settingsName !== "alert-history" },
	]

	return (
		<div className="sticky top-2 z-40 flex flex-row items-center h-12 md:h-14 px-3 sm:px-4 border-0 rounded-full mt-2 mb-3 shadow-md" style={{background:"var(--m3e-surface-container-high)"}}>
			<Suspense>
				<CommandPalette open={commandPaletteOpen} setOpen={setCommandPaletteOpen} />
			</Suspense>
			<AddSystemDialog open={addSystemDialogOpen} setOpen={setAddSystemDialogOpen} />
			<div className="flex items-center md:contents">

			<Link
				href={basePath}
				aria-label="Home"
				className="p-2 ps-0 me-3 group"
				onMouseEnter={runOnce(() => import("@/components/routes/home"))}
			>
				<Logo />
			</Link>
			<Button
				variant="outline"
				className="hidden md:block text-sm text-muted-foreground px-4"
				onClick={() => setCommandPaletteOpen(true)}
			>
				<span className="flex items-center">
					<SearchIcon className="me-1.5 h-4 w-4" />
					<Trans>Search</Trans>
					<span className="flex items-center ms-3.5">
						<Kbd>{isMac ? "⌘" : "Ctrl"}</Kbd>
						<Kbd>K</Kbd>
					</span>
				</span>
			</Button>

			{/* mobile menu */}
			<div className="ms-auto flex items-center text-xl md:hidden">
				<ModeToggle />
				<Button variant="ghost" size="icon" onClick={() => setCommandPaletteOpen(true)}>
					<SearchIcon className="h-[1.2rem] w-[1.2rem]" />
				</Button>
				<DropdownMenu>
					<DropdownMenuTrigger
						onMouseEnter={() => import("@/components/routes/settings/general")}
						className="ms-1 flex size-10 items-center justify-center rounded-full active:bg-secondary"
						aria-label="Open Menu"
					>
						<MenuIcon className="size-6" />
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-60 rounded-3xl p-2">
						<DropdownMenuLabel className="max-w-52 truncate">{pb.authStore.record?.email}</DropdownMenuLabel>
						<DropdownMenuSeparator />
						{/* primary navigation: rarely used, lives in the hamburger */}
						<DropdownMenuGroup aria-label="Primary">
							{navItems.map(({ key, href, label, Icon, active }) => (
								<DropdownMenuItem key={key} asChild className={cn("rounded-full px-3.5 py-2.5 text-[15px] font-bold", active && "bg-secondary text-secondary-foreground")}>
									<Link href={href} aria-current={active ? "page" : undefined} className="flex items-center">
										<Icon className="h-5 w-5 me-3" strokeWidth={1.8} />
										{label}
									</Link>
								</DropdownMenuItem>
							))}
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							{isAdmin() && (
								<DropdownMenuSub>
									<DropdownMenuSubTrigger>
										<UserIcon className="h-4 w-4 me-2.5" />
										<Trans>Admin</Trans>
									</DropdownMenuSubTrigger>
									<DropdownMenuSubContent>{AdminLinks}</DropdownMenuSubContent>
								</DropdownMenuSub>
							)}
							{!isReadOnlyUser() && (
								<DropdownMenuItem
									className="flex items-center"
									onSelect={() => {
										setAddSystemDialogOpen(true)
									}}
								>
									<PlusIcon className="h-4 w-4 me-2.5" />
									<Trans>Add System</Trans>
								</DropdownMenuItem>
							)}
						</DropdownMenuGroup>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>
							<DropdownMenuItem onSelect={logOut} className="flex items-center">
								<LogOutIcon className="h-4 w-4 me-2.5" />
								<Trans>Log Out</Trans>
							</DropdownMenuItem>
						</DropdownMenuGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>

			</div>
			{/* desktop nav: labeled pills, active page highlighted */}
			<nav
				className="hidden md:flex items-center gap-1 ms-auto"
				aria-label="Primary"
				onMouseEnter={() => import("@/components/routes/settings/general")}
			>
				{navItems.map(({ key, href, label, Icon, active }) => (
					<Link
						key={key}
						href={href}
						aria-current={active ? "page" : undefined}
						className={cn(
							"flex items-center gap-1.5 rounded-full px-3.5 py-2 text-sm font-bold transition-colors",
							active ? "bg-secondary text-secondary-foreground" : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
						)}
					>
						<Icon className="h-4 w-4" strokeWidth={1.8} />
						{label}
					</Link>
				))}
				<ModeToggle />
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<button aria-label="User Actions" className={cn(buttonVariants({ variant: "ghost", size: "icon" }))}>
							<UserIcon className="h-[1.2rem] w-[1.2rem]" />
						</button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align={isReadOnlyUser() ? "end" : "center"} className="min-w-44">
						<DropdownMenuLabel>{pb.authStore.record?.email}</DropdownMenuLabel>
						<DropdownMenuSeparator />
						{isAdmin() && (
							<>
								{AdminLinks}
								<DropdownMenuSeparator />
							</>
						)}
						<DropdownMenuItem onSelect={logOut}>
							<LogOutIcon className="me-2.5 h-4 w-4" />
							<span>
								<Trans>Log Out</Trans>
							</span>
						</DropdownMenuItem>
					</DropdownMenuContent>
				</DropdownMenu>
				{!isReadOnlyUser() && (
					<Button variant="outline" className="flex gap-1 ms-2" onClick={() => setAddSystemDialogOpen(true)}>
						<PlusIcon className="h-4 w-4 -ms-1" />
						<Trans>Add System</Trans>
					</Button>
				)}
			</nav>
		</div>
	)
}

const Kbd = ({ children }: { children: React.ReactNode }) => (
	<kbd className="pointer-events-none inline-flex h-5 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground opacity-100">
		{children}
	</kbd>
)

function AdminDropdownGroup() {
	return (
		<DropdownMenuGroup>
			<DropdownMenuItem asChild>
				<a href={prependBasePath("/_/#/collections?collection=users")} target="_blank">
					<UsersIcon className="me-2.5 h-4 w-4" />
					<span>
						<Trans>Users</Trans>
					</span>
				</a>
			</DropdownMenuItem>
			<DropdownMenuItem asChild>
				<a href={prependBasePath("/_/#/collections?collection=systems")} target="_blank">
					<ServerIcon className="me-2.5 h-4 w-4" />
					<span>
						<Trans>Systems</Trans>
					</span>
				</a>
			</DropdownMenuItem>
			<DropdownMenuItem asChild>
				<a href={prependBasePath("/_/#/logs")} target="_blank">
					<LogsIcon className="me-2.5 h-4 w-4" />
					<span>
						<Trans>Logs</Trans>
					</span>
				</a>
			</DropdownMenuItem>
			<DropdownMenuItem asChild>
				<a href={prependBasePath("/_/#/settings/backups")} target="_blank">
					<DatabaseBackupIcon className="me-2.5 h-4 w-4" />
					<span>
						<Trans>Backups</Trans>
					</span>
				</a>
			</DropdownMenuItem>
		</DropdownMenuGroup>
	)
}
