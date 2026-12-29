package local.tuvavideos.tuvatv;

import android.app.Activity;
import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Build;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import java.net.Inet4Address;
import java.net.InetAddress;

/** window.TuvaAndroid. These run on a WebView thread, not the UI thread: anything touching the window is posted. */
public final class Bridge {
    private final Activity activity;

    Bridge(Activity activity) {
        this.activity = activity;
    }

    /** The TV's IPv4 address on its active network, or "". The shell sweeps its /24. */
    @JavascriptInterface
    public String ip() {
        try {
            ConnectivityManager cm = (ConnectivityManager) activity.getSystemService(Context.CONNECTIVITY_SERVICE);
            Network network = cm.getActiveNetwork();
            LinkProperties link = network == null ? null : cm.getLinkProperties(network);
            if (link == null) return "";
            for (LinkAddress a : link.getLinkAddresses()) {
                InetAddress addr = a.getAddress();
                if (addr instanceof Inet4Address && !addr.isLoopbackAddress()) return addr.getHostAddress();
            }
        } catch (RuntimeException e) {
            return "";
        }
        return "";
    }

    /** Goes into the X-Tuva-TV header, so printable ASCII only. It starts with "Google TV" (the Playback profile). */
    @JavascriptInterface
    public String model() {
        return ("Google TV " + Build.MANUFACTURER + " " + Build.MODEL).replaceAll("[^\\x20-\\x7e]", "");
    }

    @JavascriptInterface
    public void exit() {
        activity.runOnUiThread(activity::finish);
    }

    @JavascriptInterface
    public void keepScreenOn(boolean on) {
        activity.runOnUiThread(() -> {
            if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }
}
