import { Ionicons } from '@expo/vector-icons'
import { router } from 'expo-router'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
  type ChatMessage,
  useOpenAIRealtimeConversation,
} from '../src/hooks/useOpenAIRealtimeConversation'
import { getStoredMirrorProfile } from '../src/storage/mirrorStorage'

type MirrorState = 'idle' | 'starting' | 'listening' | 'response'

function getGreeting(date: Date) {
  const hour = date.getHours()
  if (hour < 12) return 'good morning'
  if (hour < 18) return 'good afternoon'
  return 'good evening'
}

function formatDate(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'long',
    weekday: 'long',
  }).format(date)
}

function formatTime(date: Date) {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  }).format(date)
}

function latestAssistantMessage(messages: ChatMessage[]) {
  return messages.filter((message) => message.role === 'assistant').at(-1)?.text.trim() ?? ''
}

export default function ConversationScreen() {
  const {
    statusKind,
    messages,
    startConversation,
    stopConversation,
    connecting,
    sessionActive,
    userSpeaking,
  } = useOpenAIRealtimeConversation()

  const [now, setNow] = useState(() => new Date())
  const [patientName, setPatientName] = useState('Margaret')
  const [nurseName, setNurseName] = useState('your nurse')
  const [visibleAssistantText, setVisibleAssistantText] = useState('')
  const [endingConversation, setEndingConversation] = useState(false)
  const responseOpacity = useRef(new Animated.Value(0)).current
  const endingRef = useRef(false)

  const assistantText = latestAssistantMessage(messages)
  const greeting = getGreeting(now)
  const busy = connecting || sessionActive

  const mirrorState: MirrorState = useMemo(() => {
    if (connecting) return 'starting'
    if (visibleAssistantText || statusKind === 'speaking') return 'response'
    if (sessionActive || statusKind === 'listening' || statusKind === 'processing') return 'listening'
    return 'idle'
  }, [connecting, sessionActive, statusKind, visibleAssistantText])

  useEffect(() => {
    const timerId = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(timerId)
  }, [])

  useEffect(() => {
    let mounted = true

    async function loadProfile() {
      const profile = await getStoredMirrorProfile()
      if (!mounted) return
      setPatientName(profile.patientName ?? 'Margaret')
      setNurseName(profile.nurseName ?? 'your nurse')
    }

    void loadProfile()
    return () => {
      mounted = false
    }
  }, [])

  useEffect(() => {
    if (!assistantText) return
    setVisibleAssistantText(assistantText)
    Animated.timing(responseOpacity, {
      duration: 260,
      easing: Easing.out(Easing.cubic),
      toValue: 1,
      useNativeDriver: true,
    }).start()
  }, [assistantText, responseOpacity])

  async function handleStart() {
    if (busy) return
    await startConversation()
  }

  async function handleEnd() {
    if (endingRef.current) return
    endingRef.current = true
    setEndingConversation(true)
    try {
      await stopConversation()
      router.replace({
        pathname: '/conversation-closing',
        params: { nurseName },
      })
    } catch {
      endingRef.current = false
      setEndingConversation(false)
    }
  }

  return (
    <SafeAreaView style={styles.safeArea}>
      <View style={styles.stage}>
        <View style={styles.mirrorCard}>
          {mirrorState === 'idle' ? (
            <IdleScreen
              date={formatDate(now)}
              greeting={greeting}
              onStart={() => void handleStart()}
              patientName={patientName}
              time={formatTime(now)}
            />
          ) : null}

          {mirrorState === 'starting' ? (
            <StartScreen greeting={greeting} patientName={patientName} />
          ) : null}

          {mirrorState === 'listening' ? (
            <ListeningScreen userSpeaking={userSpeaking} />
          ) : null}

          {mirrorState === 'response' ? (
            <ResponseScreen
              assistantText={visibleAssistantText || 'How did you sleep last night?'}
              disabled={endingConversation}
              onEnd={() => void handleEnd()}
              opacity={responseOpacity}
              userSpeaking={userSpeaking}
            />
          ) : null}
        </View>
      </View>
    </SafeAreaView>
  )
}

function IdleScreen({
  date,
  greeting,
  onStart,
  patientName,
  time,
}: {
  date: string
  greeting: string
  onStart: () => void
  patientName: string
  time: string
}) {
  return (
    <Pressable style={styles.fillCenter} onPress={onStart}>
      <View style={styles.idleCopy}>
        <Text style={styles.greeting}>Good {greeting.replace('good ', '')},</Text>
        <Text style={styles.patientName}>{patientName}</Text>
      </View>
      <View style={styles.dateBlock}>
        <Text style={styles.date}>{date}</Text>
        <Text style={styles.time}>{time}</Text>
      </View>
      <View style={styles.startPrompt}>
        <Text style={styles.promptMain}>Say “Hello Aria”</Text>
        <Text style={styles.promptSub}>to begin</Text>
      </View>
      <View style={styles.infoTiles}>
        <InfoTile icon="sunny-outline" primary="24°C" secondary="Partly cloudy" />
        <InfoTile icon="calendar-outline" primary="Medication" secondary="9:00 AM" />
      </View>
    </Pressable>
  )
}

function StartScreen({ greeting, patientName }: { greeting: string; patientName: string }) {
  return (
    <View style={styles.fillCenter}>
      <AriaAvatar size={160} />
      <View style={styles.startCopy}>
        <Text style={styles.startText}>Hi {patientName},</Text>
        <Text style={styles.startText}>{greeting}.</Text>
        <Text style={styles.startText}>Let’s have a short chat.</Text>
      </View>
      <Waveform active muted />
      <ActivityIndicator color={colors.taupe} />
    </View>
  )
}

function ListeningScreen({ userSpeaking }: { userSpeaking: boolean }) {
  return (
    <View style={styles.fillCenter}>
      <View style={styles.glow}>
        <AriaAvatar size={138} />
      </View>
      <View style={styles.micButton}>
        <Ionicons name="mic" size={34} color={colors.goldDark} />
      </View>
      <Text style={styles.listeningText}>Listening...</Text>
      <Waveform active={userSpeaking} />
    </View>
  )
}

function ResponseScreen({
  assistantText,
  disabled,
  onEnd,
  opacity,
  userSpeaking,
}: {
  assistantText: string
  disabled: boolean
  onEnd: () => void
  opacity: Animated.Value
  userSpeaking: boolean
}) {
  return (
    <View style={styles.responseScreen}>
      <Text style={styles.ariaTitle}>Aria</Text>
      <Animated.Text style={[styles.responseText, { opacity }]}>{assistantText}</Animated.Text>
      <View style={styles.responseAvatar}>
        <AriaAvatar size={112} />
      </View>
      <Waveform active={userSpeaking} cool />
      <Pressable disabled={disabled} style={[styles.endButton, disabled && styles.disabledButton]} onPress={onEnd}>
        <Text style={styles.endButtonText}>{disabled ? 'Ending...' : 'End Chat'}</Text>
        <Ionicons name="close" size={20} color={colors.text} />
      </Pressable>
    </View>
  )
}

function InfoTile({
  icon,
  primary,
  secondary,
}: {
  icon: keyof typeof Ionicons.glyphMap
  primary: string
  secondary: string
}) {
  return (
    <View style={styles.infoTile}>
      <Ionicons name={icon} size={24} color={colors.goldDark} />
      <View>
        <Text style={styles.infoPrimary}>{primary}</Text>
        <Text style={styles.infoSecondary}>{secondary}</Text>
      </View>
    </View>
  )
}

function AriaAvatar({ size }: { size: number }) {
  const faceSize = size * 0.44
  return (
    <View style={[styles.avatar, { borderRadius: size / 2, height: size, width: size }]}>
      <View
        style={[
          styles.avatarHair,
          {
            borderRadius: size * 0.26,
            height: size * 0.58,
            top: size * 0.18,
            width: size * 0.56,
          },
        ]}
      />
      <View
        style={[
          styles.avatarFace,
          {
            borderRadius: faceSize / 2,
            height: faceSize,
            marginTop: size * 0.12,
            width: faceSize,
          },
        ]}
      >
        <View style={styles.avatarEyes}>
          <View style={styles.avatarEye} />
          <View style={styles.avatarEye} />
        </View>
        <View style={styles.avatarSmile} />
      </View>
    </View>
  )
}

function Waveform({
  active,
  cool = false,
  muted = false,
}: {
  active: boolean
  cool?: boolean
  muted?: boolean
}) {
  const pulse = useRef(new Animated.Value(0)).current

  useEffect(() => {
    if (!active) {
      pulse.stopAnimation()
      pulse.setValue(0)
      return
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(pulse, {
          duration: 360,
          easing: Easing.inOut(Easing.quad),
          toValue: 1,
          useNativeDriver: true,
        }),
        Animated.timing(pulse, {
          duration: 360,
          easing: Easing.inOut(Easing.quad),
          toValue: 0,
          useNativeDriver: true,
        }),
      ]),
    )
    loop.start()
    return () => loop.stop()
  }, [active, pulse])

  const baseBars = [6, 11, 18, 9, 25, 13, 32, 15, 23, 10, 17, 8, 5]
  const scale = pulse.interpolate({
    inputRange: [0, 1],
    outputRange: [0.72, 1.35],
  })

  return (
    <View style={styles.waveform}>
      {baseBars.map((height, index) => (
        <Animated.View
          key={`${height}-${index}`}
          style={[
            styles.waveBar,
            {
              backgroundColor: cool ? colors.blue : colors.goldDark,
              height,
              opacity: muted ? 0.38 : active ? 1 : 0.42,
              transform: [{ scaleY: active && index % 2 === 0 ? scale : 1 }],
            },
          ]}
        />
      ))}
    </View>
  )
}

const colors = {
  background: '#FFF9F1',
  card: '#FFFBF4',
  sand: '#F6F1E8',
  beige: '#EDE5D6',
  gold: '#E7CFA6',
  goldDark: '#C89755',
  taupe: '#BBAFA0',
  text: '#282828',
  secondary: '#686868',
  blue: '#5F87D8',
}

const styles = StyleSheet.create({
  safeArea: {
    backgroundColor: colors.background,
    flex: 1,
  },
  stage: {
    alignItems: 'center',
    backgroundColor: colors.background,
    flex: 1,
    justifyContent: 'center',
    padding: 18,
  },
  mirrorCard: {
    backgroundColor: colors.card,
    borderColor: '#F1E5D2',
    borderRadius: 8,
    borderWidth: 1,
    height: '100%',
    maxHeight: 760,
    maxWidth: 430,
    minHeight: 620,
    overflow: 'hidden',
    shadowColor: '#D8C6A8',
    shadowOffset: { height: 10, width: 0 },
    shadowOpacity: 0.22,
    shadowRadius: 22,
    width: '100%',
  },
  fillCenter: {
    alignItems: 'center',
    flex: 1,
    gap: 28,
    justifyContent: 'center',
    padding: 28,
  },
  idleCopy: {
    alignItems: 'center',
    gap: 6,
  },
  greeting: {
    color: colors.text,
    fontSize: 26,
    fontWeight: '500',
  },
  patientName: {
    color: colors.text,
    fontSize: 40,
    fontWeight: '500',
  },
  dateBlock: {
    alignItems: 'center',
    gap: 8,
  },
  date: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '700',
  },
  time: {
    color: colors.text,
    fontSize: 32,
    fontWeight: '800',
  },
  startPrompt: {
    alignItems: 'center',
    gap: 4,
  },
  promptMain: {
    color: colors.text,
    fontSize: 24,
    fontWeight: '900',
  },
  promptSub: {
    color: colors.text,
    fontSize: 22,
    fontWeight: '800',
  },
  infoTiles: {
    bottom: 34,
    flexDirection: 'row',
    gap: 12,
    left: 20,
    position: 'absolute',
    right: 20,
  },
  infoTile: {
    alignItems: 'center',
    backgroundColor: '#FFF4E2',
    borderColor: '#F0DEC1',
    borderRadius: 8,
    borderWidth: 1,
    flex: 1,
    flexDirection: 'row',
    gap: 10,
    justifyContent: 'center',
    minHeight: 70,
  },
  infoPrimary: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '900',
  },
  infoSecondary: {
    color: colors.secondary,
    fontSize: 10,
    fontWeight: '700',
  },
  startCopy: {
    alignItems: 'center',
    gap: 2,
  },
  startText: {
    color: colors.text,
    fontSize: 24,
    fontWeight: '900',
    lineHeight: 32,
    textAlign: 'center',
  },
  glow: {
    alignItems: 'center',
    backgroundColor: '#FDF6EC',
    borderColor: '#F7FAFA',
    borderRadius: 102,
    borderWidth: 8,
    height: 196,
    justifyContent: 'center',
    shadowColor: '#C8D8F0',
    shadowOpacity: 0.65,
    shadowRadius: 24,
    width: 196,
  },
  micButton: {
    alignItems: 'center',
    backgroundColor: '#FFFDF9',
    borderRadius: 42,
    height: 78,
    justifyContent: 'center',
    shadowColor: '#D6C5AA',
    shadowOpacity: 0.26,
    shadowRadius: 14,
    width: 78,
  },
  listeningText: {
    color: colors.secondary,
    fontSize: 24,
    fontWeight: '900',
  },
  responseScreen: {
    flex: 1,
    padding: 34,
    paddingTop: 78,
  },
  ariaTitle: {
    color: colors.text,
    fontSize: 24,
    fontWeight: '800',
    marginBottom: 28,
  },
  responseText: {
    color: colors.text,
    fontSize: 28,
    fontWeight: '800',
    lineHeight: 38,
    minHeight: 120,
  },
  responseAvatar: {
    alignItems: 'center',
    marginTop: 12,
  },
  endButton: {
    alignItems: 'center',
    alignSelf: 'center',
    backgroundColor: '#FFFFFF',
    borderColor: '#EEE0CC',
    borderRadius: 8,
    borderWidth: 1,
    bottom: 34,
    flexDirection: 'row',
    gap: 20,
    justifyContent: 'center',
    minWidth: 210,
    paddingHorizontal: 24,
    paddingVertical: 18,
    position: 'absolute',
    shadowColor: '#D8C6A8',
    shadowOpacity: 0.22,
    shadowRadius: 12,
  },
  endButtonText: {
    color: colors.text,
    fontSize: 18,
    fontWeight: '800',
  },
  disabledButton: {
    opacity: 0.55,
  },
  avatar: {
    alignItems: 'center',
    backgroundColor: '#FDF0E0',
    borderColor: '#FFFFFF',
    borderWidth: 4,
    justifyContent: 'center',
  },
  avatarHair: {
    backgroundColor: '#7A4D33',
    position: 'absolute',
  },
  avatarFace: {
    alignItems: 'center',
    backgroundColor: '#F2C4A5',
    justifyContent: 'center',
  },
  avatarEyes: {
    flexDirection: 'row',
    gap: 12,
  },
  avatarEye: {
    backgroundColor: colors.text,
    borderRadius: 4,
    height: 7,
    width: 7,
  },
  avatarSmile: {
    borderBottomColor: '#9A5F53',
    borderBottomWidth: 2,
    borderRadius: 12,
    height: 10,
    marginTop: 10,
    width: 24,
  },
  waveform: {
    alignItems: 'center',
    alignSelf: 'center',
    flexDirection: 'row',
    gap: 4,
    height: 48,
    justifyContent: 'center',
    marginTop: 18,
    width: 250,
  },
  waveBar: {
    borderRadius: 99,
    width: 3,
  },
})
