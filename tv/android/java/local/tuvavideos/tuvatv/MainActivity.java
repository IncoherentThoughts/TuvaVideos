package local.tuvavideos.tuvatv;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.view.KeyEvent;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** The TV shell (tv/shell/, packaged as assets) in a full-screen WebView. The page does everything else. */
public final class MainActivity extends Activity {
    private static final String SHELL = "file:///android_asset/index.html";
    /** The shell and the UI are drawn 1920 CSS pixels wide, whatever the TV's density. */
    private static final int LAYOUT_WIDTH = 1920;

    private WebView web;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        WebView.setWebContentsDebuggingEnabled(true);
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(0x1f, 0x1e, 0x1d));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setTextZoom(100);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        // index.html asks for initial-scale=1, which is one CSS pixel per dp (960 across on a 1080p TV): override it
        // with physical pixels per CSS pixel, in percent.
        web.setInitialScale(Math.round(getResources().getDisplayMetrics().widthPixels * 100f / LAYOUT_WIDTH));
        web.addJavascriptInterface(new Bridge(this), "TuvaAndroid");
        web.setWebViewClient(new WebViewClient() {
            // the bridge stays with the packaged page: nothing may navigate elsewhere
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.getUrl().toString().startsWith("file:///android_asset/");
            }

            // without this a crashed or reclaimed renderer takes the app down with it
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                recreate();
                return true;
            }
        });
        setContentView(web);
        web.requestFocus();
        web.loadUrl(SHELL);
    }

    /**
     * The remote. A mapped key goes to the page as a synthetic KeyboardEvent carrying the TV's key code, and is
     * consumed here so the WebView never delivers it a second time. That includes Back: only TuvaAndroid.exit()
     * finishes the activity.
     */
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        KeyMap.Key key = KeyMap.get(event.getKeyCode());
        if (key == null) return super.dispatchKeyEvent(event);
        if (event.getAction() == KeyEvent.ACTION_DOWN) send("keydown", key, event.getRepeatCount() > 0);
        else if (event.getAction() == KeyEvent.ACTION_UP) send("keyup", key, false);
        return true;
    }

    /** A Back that arrives as something other than a key (a system gesture) is the page's too. */
    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        KeyMap.Key back = KeyMap.get(KeyEvent.KEYCODE_BACK);
        send("keydown", back, false);
        send("keyup", back, false);
    }

    // key.name comes from KeyMap's constants, so it needs no escaping
    private void send(String type, KeyMap.Key key, boolean repeat) {
        web.evaluateJavascript(
                "(function(c){var e=new KeyboardEvent('" + type + "',{key:'" + key.name + "',repeat:" + repeat
                        + ",bubbles:true,cancelable:true});"
                        + "Object.defineProperty(e,'keyCode',{get:function(){return c}});"
                        + "Object.defineProperty(e,'which',{get:function(){return c}});"
                        + "(document.activeElement||document.body||document).dispatchEvent(e)})(" + key.code + ")",
                null);
    }

    @Override
    protected void onStart() {
        super.onStart();
        web.onResume();
        web.resumeTimers();
    }

    // Hidden (Home, another app, standby): WebView.onPause alone does not stop sound, so pause the media first.
    @Override
    protected void onStop() {
        web.evaluateJavascript("document.querySelectorAll('video,audio').forEach(function(m){m.pause()})", null);
        web.onPause();
        web.pauseTimers();
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        web.destroy();
        super.onDestroy();
    }
}
