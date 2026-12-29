package local.tuvavideos.tuvatv;

import android.util.SparseArray;
import android.view.KeyEvent;

/**
 * The only place an Android key code becomes a TV key. Names and codes are those of TV_KEYS in src/tv/keys.ts;
 * test/gtv-install.test.ts reads the table below and compares it, so keep each entry on one line.
 * Keys not listed (volume, Home, power, a keyboard's letters) are left to Android and the WebView.
 */
final class KeyMap {
    static final class Key {
        final String name;
        final int code;

        private Key(String name, int code) {
            this.name = name;
            this.code = code;
        }
    }

    private static final SparseArray<Key> KEYS = new SparseArray<>();

    private static void add(int android, String name, int code) {
        KEYS.put(android, new Key(name, code));
    }

    static Key get(int android) {
        return KEYS.get(android);
    }

    static {
        add(KeyEvent.KEYCODE_DPAD_LEFT, "ArrowLeft", 37);
        add(KeyEvent.KEYCODE_DPAD_UP, "ArrowUp", 38);
        add(KeyEvent.KEYCODE_DPAD_RIGHT, "ArrowRight", 39);
        add(KeyEvent.KEYCODE_DPAD_DOWN, "ArrowDown", 40);
        add(KeyEvent.KEYCODE_DPAD_CENTER, "Enter", 13);
        add(KeyEvent.KEYCODE_ENTER, "Enter", 13);
        add(KeyEvent.KEYCODE_NUMPAD_ENTER, "Enter", 13);
        add(KeyEvent.KEYCODE_BUTTON_A, "Enter", 13);
        add(KeyEvent.KEYCODE_BACK, "Back", 10009);
        add(KeyEvent.KEYCODE_BUTTON_B, "Back", 10009);
        add(KeyEvent.KEYCODE_ESCAPE, "Back", 10009);
        add(KeyEvent.KEYCODE_CHANNEL_UP, "ChannelUp", 427);
        add(KeyEvent.KEYCODE_CHANNEL_DOWN, "ChannelDown", 428);
        add(KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, "MediaPlayPause", 10252);
        add(KeyEvent.KEYCODE_MEDIA_PLAY, "MediaPlay", 415);
        add(KeyEvent.KEYCODE_MEDIA_PAUSE, "MediaPause", 19);
        add(KeyEvent.KEYCODE_MEDIA_REWIND, "MediaRewind", 412);
        add(KeyEvent.KEYCODE_MEDIA_FAST_FORWARD, "MediaFastForward", 417);
        add(KeyEvent.KEYCODE_MEDIA_PREVIOUS, "MediaTrackPrevious", 10232);
        add(KeyEvent.KEYCODE_MEDIA_NEXT, "MediaTrackNext", 10233);
        add(KeyEvent.KEYCODE_PROG_RED, "ColorF0Red", 403);
        add(KeyEvent.KEYCODE_PROG_GREEN, "ColorF1Green", 404);
        add(KeyEvent.KEYCODE_PROG_YELLOW, "ColorF2Yellow", 405);
        add(KeyEvent.KEYCODE_PROG_BLUE, "ColorF3Blue", 406);
        add(KeyEvent.KEYCODE_INFO, "Info", 457);
        add(KeyEvent.KEYCODE_0, "0", 48);
        add(KeyEvent.KEYCODE_NUMPAD_0, "0", 48);
        add(KeyEvent.KEYCODE_1, "1", 49);
        add(KeyEvent.KEYCODE_NUMPAD_1, "1", 49);
        add(KeyEvent.KEYCODE_2, "2", 50);
        add(KeyEvent.KEYCODE_NUMPAD_2, "2", 50);
        add(KeyEvent.KEYCODE_3, "3", 51);
        add(KeyEvent.KEYCODE_NUMPAD_3, "3", 51);
        add(KeyEvent.KEYCODE_4, "4", 52);
        add(KeyEvent.KEYCODE_NUMPAD_4, "4", 52);
        add(KeyEvent.KEYCODE_5, "5", 53);
        add(KeyEvent.KEYCODE_NUMPAD_5, "5", 53);
        add(KeyEvent.KEYCODE_6, "6", 54);
        add(KeyEvent.KEYCODE_NUMPAD_6, "6", 54);
        add(KeyEvent.KEYCODE_7, "7", 55);
        add(KeyEvent.KEYCODE_NUMPAD_7, "7", 55);
        add(KeyEvent.KEYCODE_8, "8", 56);
        add(KeyEvent.KEYCODE_NUMPAD_8, "8", 56);
        add(KeyEvent.KEYCODE_9, "9", 57);
        add(KeyEvent.KEYCODE_NUMPAD_9, "9", 57);
    }
}
