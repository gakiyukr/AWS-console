"use client";

import { Button } from "@heroui/react/button";
import {
  Activity,
  CloudCog,
  Cpu,
  Globe2,
  KeyRound,
  LayoutDashboard,
  Menu,
  Network,
  ScrollText,
  Server,
  Settings,
  Share2,
  Users,
  X,
  Zap,
} from "lucide-react";
import Link from "next/link";
import { readJson } from "@/lib/api-client";
import { usePathname } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

const navigation = [
  { href: "/", label: "總覽", icon: LayoutDashboard },
  { href: "/ec2", label: "AWS EC2", icon: Server },
  { href: "/lightsail", label: "AWS Lightsail", icon: Zap },
  { href: "/instances", label: "OCI 執行個體", icon: Cpu },
  { href: "/network", label: "OCI 網路", icon: Network },
  { href: "/tenant", label: "OCI 租戶", icon: Users },
  { href: "/observability", label: "OCI 監控", icon: Activity },
  { href: "/reserved-ips", label: "OCI 保留 IP", icon: Globe2 },
  { href: "/logs", label: "操作日誌", icon: ScrollText },
  { href: "/accounts", label: "帳號管理", icon: KeyRound },
  { href: "/share", label: "分享連結", icon: Share2 },
  { href: "/settings", label: "設定", icon: Settings },
];

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  // 側欄使用者資訊：查詢 /api/session 帶出登入 email；未登入時顯示佔位
  const [userEmail, setUserEmail] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const response = await fetch("/api/session");
        if (!response.ok) return;
        const payload = await readJson<{ authenticated?: boolean; user?: { email: string } | null }>(response);
        if (!cancelled && payload.authenticated) {
          setUserEmail(payload.user?.email || null);
        }
      } catch {
        // session 查詢失敗不影響導覽
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="min-h-screen bg-background">
      {mobileOpen && (
        <button
          aria-label="關閉導覽選單"
          className="fixed inset-0 z-30 bg-black/35 lg:hidden"
          onClick={() => setMobileOpen(false)}
        />
      )}

      <aside
        className={`fixed inset-y-0 left-0 z-40 flex w-64 flex-col border-r border-divider bg-surface transition-transform duration-200 lg:translate-x-0 ${
          mobileOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <div className="flex h-16 items-center gap-3 border-b border-divider px-5">
          <span className="grid size-9 place-items-center rounded-lg bg-accent text-accent-foreground">
            <CloudCog aria-hidden="true" size={20} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold">Cloud Console</p>
            <p className="text-xs text-muted">多雲基礎設施主控台</p>
          </div>
          <Button
            aria-label="關閉導覽選單"
            className="lg:hidden"
            isIconOnly
            size="sm"
            variant="ghost"
            onPress={() => setMobileOpen(false)}
          >
            <X aria-hidden="true" size={18} />
          </Button>
        </div>

        <nav aria-label="主要導覽" className="flex-1 space-y-1 overflow-y-auto p-3">
          {navigation.map(({ href, label, icon: Icon }) => {
            const active = href === "/" ? pathname === href : pathname.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors ${
                  active
                    ? "bg-accent-soft text-accent-soft-foreground"
                    : "text-muted hover:bg-default hover:text-foreground"
                }`}
                onClick={() => setMobileOpen(false)}
              >
                <Icon aria-hidden="true" size={18} />
                {label}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-divider p-3">
          <div className="flex items-center gap-3 rounded-lg px-2 py-2">
            <span className="grid size-9 place-items-center rounded-full bg-default text-sm font-semibold">
              {userEmail ? userEmail.slice(0, 1).toUpperCase() : "?"}
            </span>
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{userEmail || "SSO 使用者"}</p>
              <p className="truncate text-xs text-muted">{userEmail ? "已登入" : "尚未連接 session"}</p>
            </div>
          </div>
        </div>
      </aside>

      <div className="lg:pl-64">
        <header className="sticky top-0 z-20 flex h-16 items-center border-b border-divider bg-background/90 px-4 backdrop-blur-md sm:px-6 lg:px-8">
          <Button
            aria-label="開啟導覽選單"
            className="mr-3 lg:hidden"
            isIconOnly
            size="sm"
            variant="ghost"
            onPress={() => setMobileOpen(true)}
          >
            <Menu aria-hidden="true" size={20} />
          </Button>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm text-muted">Cloud Console</p>
          </div>
          <span className="text-xs text-muted">生產環境</span>
        </header>

        <main className="mx-auto w-full max-w-[1600px] px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {children}
        </main>
      </div>
    </div>
  );
}
