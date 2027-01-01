package com.nutritrace.app;

import android.content.res.Configuration;
import android.graphics.Color;
import android.view.View;
import android.view.Window;

import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Matches the status and navigation bars to the theme the app is showing:
 * their icons, and the strip behind them on an older WebView, where the page
 * stops short of the bars (src/lib/bar-theme.js).
 */
@CapacitorPlugin(name = "BarTheme")
public class BarThemePlugin extends Plugin {
    // --bg in src/styles/tokens.css.
    private static final int DARK_BACKGROUND = Color.parseColor("#0A0B0F");
    private static final int LIGHT_BACKGROUND = Color.parseColor("#F5F7FA");

    private Boolean dark;

    /**
     * Lets the page draw behind the status bar on Android 14 and older; from
     * Android 15 the system does it. SystemBars leaves this to the app.
     */
    @Override
    @SuppressWarnings("deprecation")
    public void load() {
        Window window = getActivity().getWindow();
        View root = window.getDecorView();
        root.setSystemUiVisibility(root.getSystemUiVisibility()
            | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        window.setStatusBarColor(Color.TRANSPARENT);
    }

    @PluginMethod
    public void set(PluginCall call) {
        final boolean next = Boolean.TRUE.equals(call.getBoolean("dark", true));
        getBridge().executeOnMainThread(() -> {
            dark = next;
            apply();
            call.resolve();
        });
    }

    /**
     * SystemBars puts its own choice back on a rotation, a fold or a theme
     * change, posted in no fixed order with this; posting twice goes after it.
     */
    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        View web = getBridge().getWebView();
        web.post(() -> web.post(this::apply));
    }

    private void apply() {
        if (dark == null || getActivity() == null) return;
        Window window = getActivity().getWindow();
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);
        window.getDecorView().setBackgroundColor(dark ? DARK_BACKGROUND : LIGHT_BACKGROUND);
    }
}
