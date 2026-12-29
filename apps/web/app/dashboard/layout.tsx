import { cookies } from 'next/headers';
import { AUTH } from 'shared/constants';
import { Sidebar } from '@/components/layout/Sidebar';
import { AppHeader } from '@/components/layout/AppHeader';
import { SidebarProvider } from './SidebarContext';
import { ActionDrawerProvider } from './ActionDrawerContext';
import { ActionDrawer } from './ActionDrawer';
import { extractIsAdmin, extractIsOwner } from '@/lib/auth-utils';

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get(AUTH.COOKIE_NAMES.ACCESS_TOKEN)?.value;
  const isAuthenticated = !!accessToken;
  const isAdmin = extractIsAdmin(accessToken);
  const isOwner = extractIsOwner(accessToken);

  return (
    <SidebarProvider isAdmin={isAdmin}>
      <ActionDrawerProvider isAuthenticated={isAuthenticated} isOwner={isOwner}>
        <div className="flex h-screen overflow-hidden bg-background">
          <a
            href="#main-content"
            className="sr-only z-50 rounded-md bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:fixed focus:left-4 focus:top-4"
          >
            Skip to main content
          </a>
          <Sidebar />
          <div className="flex flex-1 flex-col overflow-hidden">
            <AppHeader isAuthenticated={isAuthenticated} />
            {/* overflow-x-hidden: FilterBar's sticky header bleeds past its container
                with negative margins, which inflates scrollWidth without anything
                actually rendering outside the viewport.
                overscroll-contain: stops scroll from chaining to the body and tightens
                the trackpad rubber-band bounce at the top/bottom edges.
                relative: keeps absolutely positioned descendants, sr-only text
                included, inside this scroller instead of stretching the page. */}
            <main id="main-content" className="relative flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">
              {children}
            </main>
          </div>
        </div>
        <ActionDrawer />
      </ActionDrawerProvider>
    </SidebarProvider>
  );
}
