package com.devliquid.comms

import android.content.Intent
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.json.JSONObject

/**
 * Voice typing on Android: the phone's own speech service (on the phone itself where it can).
 * Words are sent to the page as they are recognised, through window.commsDictation({text, done}).
 * Started and stopped from the mic button next to the message box.
 */
class Dictation(private val activity: MainActivity) {
    private var rec: SpeechRecognizer? = null
    private var said = ""      // what earlier stretches of speech gave, kept while listening goes on
    private var stopping = false

    fun start(lang: String) = activity.withMic {
        release()
        said = ""; stopping = false
        rec = SpeechRecognizer.createSpeechRecognizer(activity).apply { setRecognitionListener(listener) }
        listen(lang)
    }

    private var lang = "en"
    private fun listen(l: String) {
        lang = l
        val i = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, l)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            // keep listening through short pauses; the user ends it with the mic button
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 4000L)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 4000L)
        rec?.startListening(i)
    }

    fun stop() {
        stopping = true
        rec?.stopListening() ?: send(JSONObject().put("done", true))
    }

    fun release() {
        rec?.destroy(); rec = null
    }

    fun send(o: JSONObject) {
        activity.web.evaluateJavascript("window.commsDictation && window.commsDictation($o)", null)
    }

    private fun join(more: String) = listOf(said, more).filter { it.isNotBlank() }.joinToString(" ")

    private val listener = object : RecognitionListener {
        override fun onPartialResults(b: Bundle) {
            val t = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
            send(JSONObject().put("text", join(t)))
        }
        override fun onResults(b: Bundle) {
            val t = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
            said = join(t)
            if (stopping) { send(JSONObject().put("text", said).put("done", true)); release() }
            else { send(JSONObject().put("text", said)); listen(lang) } // a pause: keep listening until the button is pressed
        }
        override fun onError(error: Int) {
            val quiet = error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
            if (quiet && !stopping) { listen(lang); return }
            val o = JSONObject().put("text", said).put("done", true)
            if (!quiet && error != SpeechRecognizer.ERROR_CLIENT) o.put("error", "the phone's speech service stopped (error $error)")
            send(o); release()
        }
        override fun onReadyForSpeech(p: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(v: Float) {}
        override fun onBufferReceived(b: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(t: Int, p: Bundle?) {}
    }
}
