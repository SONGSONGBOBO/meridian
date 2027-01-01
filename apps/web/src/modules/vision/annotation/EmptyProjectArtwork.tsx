export function EmptyProjectArtwork() {
  return (
    <svg
      className="vision-empty-artwork"
      viewBox="0 0 360 176"
      role="img"
      aria-label="标注示例：深蓝画面中的角色、敌人与技能按钮被矩形框标出"
    >
      <defs>
        <linearGradient id="vision-empty-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#18243a" />
          <stop offset="0.72" stopColor="#26375b" />
          <stop offset="1" stopColor="#1b2940" />
        </linearGradient>
        <linearGradient id="vision-empty-floor" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#19263d" />
          <stop offset="1" stopColor="#111a2b" />
        </linearGradient>
      </defs>
      <rect width="360" height="176" rx="12" fill="#202936" />
      <rect x="9" y="9" width="342" height="158" rx="8" fill="url(#vision-empty-sky)" />
      <circle cx="294" cy="44" r="14" fill="#eadb9d" opacity="0.92" />
      <circle cx="58" cy="34" r="1.5" fill="#b8c8e6" opacity="0.7" />
      <circle cx="82" cy="52" r="1" fill="#b8c8e6" opacity="0.55" />
      <circle cx="138" cy="29" r="1.2" fill="#b8c8e6" opacity="0.65" />
      <circle cx="324" cy="70" r="1" fill="#b8c8e6" opacity="0.5" />
      <path
        d="M9 132 L55 91 L92 114 L138 78 L184 121 L224 94 L268 126 L310 101 L351 134 V158 H9Z"
        fill="#2a3d62"
      />
      <path
        d="M9 151 L74 121 L121 142 L174 119 L224 145 L279 123 L351 149 V158 H9Z"
        fill="#1d2c47"
      />
      <rect x="72" y="29" width="94" height="16" rx="6" fill="#111827" stroke="#31415e" />
      <text x="82" y="40" fill="#f2f6fc" fontSize="8" fontWeight="700" fontFamily="Inter, sans-serif">
        HP
      </text>
      <rect x="101" y="34" width="54" height="6" rx="3" fill="#55c6a5" />

      <rect x="111" y="77" width="42" height="48" rx="2" fill="#397ce0" fillOpacity="0.12" stroke="#397ce0" strokeWidth="2" />
      <rect x="111" y="67" width="38" height="12" rx="2" fill="#397ce0" />
      <text x="116" y="76" fill="#ffffff" fontSize="7.5" fontWeight="700" fontFamily="Inter, sans-serif">
        player
      </text>
      <circle cx="132" cy="103" r="14" fill="#39c6c5" />
      <rect x="122" y="97" width="20" height="11" rx="5.5" fill="#16243b" />
      <circle cx="128" cy="102.5" r="2" fill="#b9fff5" />
      <circle cx="136" cy="102.5" r="2" fill="#b9fff5" />
      <rect x="126" y="117" width="12" height="6" rx="2" fill="#228eaa" />

      <rect x="244" y="78" width="48" height="44" rx="2" fill="#eaa13e" fillOpacity="0.1" stroke="#eaa13e" strokeWidth="2" />
      <rect x="246" y="68" width="38" height="12" rx="2" fill="#d75a4a" />
      <text x="251" y="77" fill="#ffffff" fontSize="7.5" fontWeight="700" fontFamily="Inter, sans-serif">
        enemy
      </text>
      <path d="M268 85 L282 99 L268 113 L254 99Z" fill="#e16a3f" />
      <circle cx="268" cy="99" r="6" fill="#fff2dc" />
      <circle cx="268" cy="99" r="2.5" fill="#b74029" />

      <rect x="9" y="132" width="342" height="14" fill="#177f76" opacity="0.72" />
      <rect x="9" y="146" width="342" height="21" fill="url(#vision-empty-floor)" />
      <rect x="174" y="131" width="154" height="25" rx="7" fill="#101a2d" stroke="#263958" />

      <rect x="174" y="121" width="54" height="34" rx="3" fill="#129881" fillOpacity="0.12" stroke="#129881" strokeWidth="2" />
      <rect x="177" y="111" width="50" height="12" rx="2" fill="#129881" />
      <text x="181" y="120" fill="#ffffff" fontSize="7.5" fontWeight="700" fontFamily="Inter, sans-serif">
        skill_ready
      </text>
      <circle cx="194" cy="138" r="8" fill="#d69635" stroke="#f1d38c" strokeWidth="1.5" />
      <path d="M195 132 L190 139 H194 L192 144 L199 136 H195Z" fill="#fff1c5" />
      <rect x="222" y="136" width="74" height="12" rx="5" fill="#1b2b47" />
      <rect x="228" y="140" width="54" height="4" rx="2" fill="#9fb3d1" opacity="0.72" />
    </svg>
  );
}
