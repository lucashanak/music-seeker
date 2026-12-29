//! Keep the display on while the web player asks for it (`static/js/keepawake.js`).
//!
//! Each platform holds the request through something that ends with this process, so
//! a crash cannot leave the display on: a D-Bus connection on Linux, a child tied to
//! our pid on macOS.

use std::sync::{Mutex, MutexGuard};

/// The one request this app holds. `None` = the display may sleep.
#[derive(Default)]
pub struct KeepAwake(Mutex<Option<platform::Hold>>);

impl KeepAwake {
    /// Idempotent: repeating the current state does nothing.
    pub fn set(&self, on: bool) -> Result<(), String> {
        let mut held = self.lock();
        if !on {
            *held = None; // Hold's drop gives the display back
        } else if held.is_none() {
            *held = Some(platform::hold()?);
        }
        Ok(())
    }

    fn lock(&self) -> MutexGuard<'_, Option<platform::Hold>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use gio::glib::{variant::ToVariant, Variant};
    use gio::{BusType, Cancellable, DBusCallFlags, DBusConnection, DBusConnectionFlags};

    const REASON: &str = "Music player is on screen";
    const TIMEOUT_MS: i32 = 3000;

    /// An inhibit lasts as long as the connection that asked for it. This one is
    /// private to us (not GTK's shared one), so closing it is the whole release.
    pub struct Hold(DBusConnection);

    impl Drop for Hold {
        fn drop(&mut self) {
            let _ = self.0.close_sync(Cancellable::NONE);
        }
    }

    pub fn hold() -> Result<Hold, String> {
        let address = gio::dbus_address_get_for_bus_sync(BusType::Session, Cancellable::NONE)
            .map_err(|e| format!("No session bus: {e}"))?;
        let conn = DBusConnection::for_address_sync(
            &address,
            DBusConnectionFlags::AUTHENTICATION_CLIENT
                | DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
            None,
            Cancellable::NONE,
        )
        .map_err(|e| format!("No session bus: {e}"))?;
        // Losing the bus must not take the app down with it.
        conn.set_exit_on_close(false);
        let hold = Hold(conn);

        let mut errors = Vec::new();
        // KDE, GNOME, Cinnamon and others; some serve only the older, shorter path.
        for path in ["/org/freedesktop/ScreenSaver", "/ScreenSaver"] {
            let args = ("MusicSeeker", REASON).to_variant();
            match hold.call("org.freedesktop.ScreenSaver", path, "org.freedesktop.ScreenSaver", args) {
                Ok(()) => return Ok(hold),
                Err(e) => errors.push(e),
            }
        }
        // Desktops without it: the portal. No parent window, 8 = idle, no options.
        let options = gio::glib::VariantDict::new(None).end();
        let args = Variant::tuple_from_iter(["".to_variant(), 8u32.to_variant(), options]);
        match hold.call(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.Inhibit",
            args,
        ) {
            Ok(()) => Ok(hold),
            Err(e) => {
                errors.push(e);
                Err(format!("Nothing here can keep the display on: {}", errors.join("; ")))
            }
        }
    }

    impl Hold {
        fn call(&self, name: &str, path: &str, interface: &str, args: Variant) -> Result<(), String> {
            self.0
                .call_sync(
                    Some(name),
                    path,
                    interface,
                    "Inhibit",
                    Some(&args),
                    None,
                    DBusCallFlags::NONE,
                    TIMEOUT_MS,
                    Cancellable::NONE,
                )
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use std::process::{Child, Command};

    pub struct Hold(Child);

    impl Drop for Hold {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    pub fn hold() -> Result<Hold, String> {
        // -d = the display; -w = caffeinate ends by itself when this process does.
        Command::new("/usr/bin/caffeinate")
            .args(["-d", "-w", &std::process::id().to_string()])
            .spawn()
            .map(Hold)
            .map_err(|e| format!("Could not start caffeinate: {e}"))
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
mod platform {
    pub struct Hold;

    pub fn hold() -> Result<Hold, String> {
        Err("Not supported on this system".into())
    }
}
