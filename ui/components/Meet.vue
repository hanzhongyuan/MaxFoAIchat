<script setup lang="ts">
import { useId } from 'vue'
const id = useId()
</script>
<template>
  <svg viewBox="0 0 420 288" fill="none" aria-hidden="true" class="meet">
    <defs>
      <linearGradient :id="id+'a'" x1="240" y1="125" x2="335" y2="245" gradientUnits="userSpaceOnUse">
        <stop stop-color="#8af0cf"/><stop offset="1" stop-color="#47caaa"/>
      </linearGradient>
      <linearGradient :id="id+'b'" x1="123" y1="42" x2="189" y2="162" gradientUnits="userSpaceOnUse">
        <stop stop-color="white"/><stop offset="1" stop-color="#d2ede8"/>
      </linearGradient>
    </defs>
    <g stroke="currentColor" opacity=".35">
      <circle cx="210" cy="144" r="123"/><circle cx="210" cy="144" r="94" stroke-dasharray="2 6"/>
      <ellipse cx="210" cy="144" rx="202" ry="82" transform="rotate(-21 210 144)"/>
      <ellipse cx="210" cy="144" rx="184" ry="65" transform="rotate(23 210 144)" stroke-dasharray="5 6"/>
    </g>
    <g fill="#8defcc"><circle cx="57" cy="236" r="4"/><circle cx="261" cy="32" r="5"/><circle cx="389" cy="106" r="4"/></g>
    <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2.5">
      <path d="M64 130h14m-7-7v14m101 91h8m-4-4v8"/>
      <circle cx="330" cy="179" r="4"/>
    </g>
    <path fill="#f9ce7b" d="M317 56c0 13 6 19 19 19-13 0-19 6-19 19 0-13-6-19-19-19 13 0 19-6 19-19ZM86 187c0 8 3 11 11 11-8 0-11 3-11 11 0-8-3-11-11-11 8 0 11-3 11-11Z"/>
    <g transform="rotate(-8 156 112)">
      <path d="M93 93a39 39 0 0 1 39-39h63a39 39 0 0 1 39 39v36a39 39 0 0 1-39 39h-65l-29 17a5 5 0 0 1-8-4Z" fill="#163a3b" opacity=".12" transform="translate(1 8)"/>
      <path d="M93 93a39 39 0 0 1 39-39h63a39 39 0 0 1 39 39v36a39 39 0 0 1-39 39h-65l-29 17a5 5 0 0 1-8-4Z" :fill="'url(#'+id+'b)'"/>
      <g stroke="#20635d" stroke-width="8" stroke-linecap="round">
        <path d="M139 91v9m41-9v9"/><path d="M135 119q24 28 48 0" stroke-width="6"/>
      </g>
    </g>
    <g transform="rotate(8 270 175)">
      <path d="M330 160a36 36 0 0 0-36-36h-59a36 36 0 0 0-36 36v32a36 36 0 0 0 36 36h58l30 15a5 5 0 0 0 7-4Z" fill="#163a3b" opacity=".13" transform="translate(2 9)"/>
      <path d="M330 160a36 36 0 0 0-36-36h-59a36 36 0 0 0-36 36v32a36 36 0 0 0 36 36h58l30 15a5 5 0 0 0 7-4Z" :fill="'url(#'+id+'a)'"/>
      <rect x="222" y="154" width="83" height="44" rx="22" fill="#145753"/>
      <path d="M248 171v10m30-10v10" stroke="#dcfff6" stroke-linecap="round" stroke-width="7"/>
    </g>
  </svg>
</template>
<style scoped>.meet { display: block; width: 100%; height: auto; color: #5eada0; pointer-events: none; }</style>
