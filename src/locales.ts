/**
 * The SDK's Fluent catalogues (https://projectfluent.org): every sentence a person may read or hear
 * from a satellite. Kept as strings so the catalogue ships in every bundle, with no file to load.
 * `test/i18n.test.ts` checks that every locale has every message.
 */

export const en = `
device-code-log = Pairing code: { $code }. Type it in Nestor to add this device.
device-code-display = Type this code in Nestor to add this device.
# The bundled voice has a clip for each piece of text around the digits (nestor-satellite-python's
# scripts/voice.py records them): record them again after changing this sentence.
device-code-speech = Pairing code: { $digits }. I repeat: { $digits }.
# Said aloud by a device woken while Nestor cannot be reached, from one recorded clip (same recording).
core-unreachable-speech = I can't reach Nestor right now.
headless-hint = This device has no screen and no voice, so the easiest way to pair it is an enrollment code. Add a satellite in Nestor, then set NESTOR_PAIRING_URI.
enrollment-sent = Sending the enrollment code { $code } to Nestor.
enrollment-refused = { $reason ->
    [expired] The enrollment code { $code } has expired.
    [used] The enrollment code { $code } was already used.
    [cancelled] The enrollment code { $code } was cancelled.
   *[unknown] Nestor does not know the enrollment code { $code }.
}
enrollment-fallback = Asking for a pairing code instead.
enrollment-already-refused = The enrollment code { $code } was already refused. Make a new one in Nestor.
enrollment-invalid = This is not an enrollment code. One has 8 letters and digits, like K7QF-2M9X.
enrollment-not-pending = This device no longer waits for an enrollment code.
paired = Paired with Nestor.
pairing-expired = The pairing code expired. Asking for a new one.
identify = Nestor asks this device to show itself.
too-many-attempts = Too many wrong codes were tried. Trying again in { $seconds } s.
too-many-pending = Too many devices are waiting to be paired. Trying again in { $seconds } s.
protocol-unsupported = This Nestor speaks another version of the satellite protocol. Update this device or Nestor.
invalid-request = Nestor refused this device's pairing request. Update this device or Nestor.
token-refused = Nestor no longer knows this device. Pairing it again.
link-failed = The link to Nestor failed ({ $error }). Trying again.
link-replaced = This device connected to Nestor again from elsewhere, so this connection stops.
audio-failed = The audio connection to Nestor failed ({ $error }). Trying again.
link-insecure = Nestor does not let this device film over a plain connection. Reach Nestor over https.
media-refused = Nestor asked for a camera or a call this device was not allowed or cannot give: refused.
media-failed = A session with Nestor failed ({ $error }).
media-timed-out = The session reached its { $seconds } s limit and ended.
text-not-sent = Not connected to Nestor, so this message was not sent.
camera-failed = The camera did not open, so this device cannot scan a QR code ({ $error }).
update-check-failed = Could not check for a newer version of this device's software ({ $error }).
update-installing = Installing version { $version } of this device's software, then starting again.
update-failed = Version { $version } of this device's software did not install ({ $error }).
update-not-found = Asked to install version { $version }, which this device did not find at its software's source: ignored.
microphone-failed = The microphone failed ({ $error }). Trying again in { $seconds } s.
no-trigger = Nothing wakes this device: its microphone goes to Nestor only right after a question Nestor asks aloud. Install sherpa-onnx to wake it with the household's word, or run it with --enter-to-talk to wake it with Enter.
core-unreachable = Woken, but Nestor cannot be reached: back to sleep.
wake-not-allowed = Woken, but Nestor does not take this device's microphone: back to sleep.
wake-in-call = Not woken: a call has the microphone.
wake-no-microphone = Not woken: the microphone is not open.
wake-no-audio = Not woken: the audio connection to Nestor is not up yet.
detector-failed = { $detector ->
    [word] The wake word
   *[vad] The voice activity detection
} failed on a frame, heard as nothing ({ $error }).
voice-failed = The bundled voice could not speak ({ $error }).
wake-word-listening = Listening for "{ $word }".
wake-word-variant-dropped = "{ $variant }" is not listened for: the keyword model cannot spell it ({ $error }).
wake-word-model-downloading = Downloading the wake word model { $name } ({ $megabytes } MB), once.
wake-word-failed = { $engine ->
    [keywords] Listening for "{ $word }" by keywords, not with its own model ({ $error }).
   *[none] Not listening for "{ $word }" ({ $error }).
}
tool-failed = The tool { $name } failed ({ $error }).
volume-not-kept = The volume is { $level } but could not be saved: it will be back to the saved one after a restart ({ $error }).
waking = { $state ->
    [awake] Listening.
   *[asleep] Asleep.
}
`;

export const fr = `
device-code-log = Code d'appairage : { $code }. Saisissez-le dans Nestor pour ajouter cet appareil.
device-code-display = Saisissez ce code dans Nestor pour ajouter cet appareil.
# La voix fournie a un extrait pour chaque texte autour des chiffres (scripts/voice.py de
# nestor-satellite-python les enregistre) : les réenregistrer après avoir changé cette phrase.
device-code-speech = Code d'appairage : { $digits }. Je répète : { $digits }.
core-unreachable-speech = Je n'arrive pas à joindre Nestor pour le moment.
headless-hint = Cet appareil n'a ni écran ni voix : le plus simple est de l'appairer avec un code d'enrôlement. Ajoutez un satellite dans Nestor, puis renseignez NESTOR_PAIRING_URI.
enrollment-sent = Envoi du code d'enrôlement { $code } à Nestor.
enrollment-refused = { $reason ->
    [expired] Le code d'enrôlement { $code } a expiré.
    [used] Le code d'enrôlement { $code } a déjà servi.
    [cancelled] Le code d'enrôlement { $code } a été annulé.
   *[unknown] Nestor ne connaît pas le code d'enrôlement { $code }.
}
enrollment-fallback = Je demande un code d'appairage à la place.
enrollment-already-refused = Le code d'enrôlement { $code } a déjà été refusé. Créez-en un nouveau dans Nestor.
enrollment-invalid = Ce n'est pas un code d'enrôlement. Il compte 8 lettres et chiffres, comme K7QF-2M9X.
enrollment-not-pending = Cet appareil n'attend plus de code d'enrôlement.
paired = Appairé avec Nestor.
pairing-expired = Le code d'appairage a expiré. J'en demande un nouveau.
identify = Nestor demande à cet appareil de se signaler.
too-many-attempts = Trop de codes erronés ont été essayés. Nouvel essai dans { $seconds } s.
too-many-pending = Trop d'appareils attendent d'être appairés. Nouvel essai dans { $seconds } s.
protocol-unsupported = Ce Nestor parle une autre version du protocole des satellites. Mettez à jour cet appareil ou Nestor.
invalid-request = Nestor a refusé la demande d'appairage de cet appareil. Mettez à jour cet appareil ou Nestor.
token-refused = Nestor ne connaît plus cet appareil. Nouvel appairage.
link-failed = La liaison avec Nestor a échoué ({ $error }). Nouvel essai.
link-replaced = Cet appareil s'est reconnecté à Nestor ailleurs : cette connexion s'arrête.
audio-failed = La connexion audio avec Nestor a échoué ({ $error }). Nouvel essai.
link-insecure = Nestor ne laisse pas cet appareil filmer sur une connexion non chiffrée. Joignez Nestor en https.
media-refused = Nestor a demandé une caméra ou un appel que cet appareil n'a pas le droit ou pas les moyens de donner : refusé.
media-failed = Une session avec Nestor a échoué ({ $error }).
media-timed-out = La session a atteint sa limite de { $seconds } s et s'est terminée.
text-not-sent = Pas de liaison avec Nestor : ce message n'est pas parti.
camera-failed = La caméra ne s'est pas ouverte : cet appareil ne peut pas lire de QR code ({ $error }).
update-check-failed = Impossible de chercher une nouvelle version du logiciel de cet appareil ({ $error }).
update-installing = Installation de la version { $version } du logiciel de cet appareil, puis redémarrage.
update-failed = La version { $version } du logiciel de cet appareil ne s'est pas installée ({ $error }).
update-not-found = Demande d'installer la version { $version }, que cet appareil n'a pas trouvée à la source de son logiciel : ignorée.
microphone-failed = Le micro a échoué ({ $error }). Nouvel essai dans { $seconds } s.
no-trigger = Rien ne réveille cet appareil : son micro ne part vers Nestor que juste après une question posée à voix haute par Nestor. Installez sherpa-onnx pour le réveiller avec le mot du foyer, ou lancez-le avec --enter-to-talk pour le réveiller avec Entrée.
core-unreachable = Réveillé, mais Nestor est injoignable : retour au sommeil.
wake-not-allowed = Réveillé, mais Nestor ne prend pas le micro de cet appareil : retour au sommeil.
wake-in-call = Pas réveillé : un appel a le micro.
wake-no-microphone = Pas réveillé : le micro n'est pas ouvert.
wake-no-audio = Pas réveillé : la connexion audio avec Nestor n'est pas encore établie.
detector-failed = { $detector ->
    [word] Le mot de réveil
   *[vad] La détection de la voix
} a échoué sur une trame, comptée comme rien ({ $error }).
voice-failed = La voix fournie n'a pas pu parler ({ $error }).
wake-word-listening = À l'écoute de « { $word } ».
wake-word-variant-dropped = « { $variant } » n'est pas écouté : le modèle de mots-clés ne sait pas l'épeler ({ $error }).
wake-word-model-downloading = Téléchargement du modèle de mot de réveil { $name } ({ $megabytes } Mo), une seule fois.
wake-word-failed = { $engine ->
    [keywords] « { $word } » est écouté par mots-clés, pas avec son propre modèle ({ $error }).
   *[none] « { $word } » n'est pas écouté ({ $error }).
}
tool-failed = L'outil { $name } a échoué ({ $error }).
volume-not-kept = Le volume est à { $level } mais n'a pas pu être enregistré : il reviendra au dernier enregistré au redémarrage ({ $error }).
waking = { $state ->
    [awake] J'écoute.
   *[asleep] Endormi.
}
`;

/** The messages every catalogue has. */
export type MessageId =
  | "device-code-log"
  | "device-code-display"
  | "device-code-speech"
  | "core-unreachable-speech"
  | "headless-hint"
  | "enrollment-sent"
  | "enrollment-refused"
  | "enrollment-fallback"
  | "enrollment-already-refused"
  | "enrollment-invalid"
  | "enrollment-not-pending"
  | "paired"
  | "pairing-expired"
  | "identify"
  | "too-many-attempts"
  | "too-many-pending"
  | "protocol-unsupported"
  | "invalid-request"
  | "token-refused"
  | "link-failed"
  | "link-replaced"
  | "audio-failed"
  | "link-insecure"
  | "media-refused"
  | "media-failed"
  | "media-timed-out"
  | "text-not-sent"
  | "camera-failed"
  | "update-check-failed"
  | "update-installing"
  | "update-failed"
  | "update-not-found"
  | "microphone-failed"
  | "no-trigger"
  | "core-unreachable"
  | "wake-not-allowed"
  | "wake-in-call"
  | "wake-no-microphone"
  | "wake-no-audio"
  | "detector-failed"
  | "voice-failed"
  | "wake-word-listening"
  | "wake-word-variant-dropped"
  | "wake-word-model-downloading"
  | "wake-word-failed"
  | "tool-failed"
  | "volume-not-kept"
  | "waking";
