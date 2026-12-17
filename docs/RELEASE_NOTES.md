## Mega Sinc 1.8.4

Sincronização automática de múltiplas câmeras e gravadores pelo áudio.

### Downloads
| Arquivo | Para |
|---|---|
| `MegaSinc-macOS-arm64.dmg` | Mac M1, M2, M3, M4 |
| `MegaSinc-macOS-x86_64.dmg` | Mac Intel |
| `MegaSinc-Setup-1.8.4.exe` | Windows (instalador) |
| `MegaSinc-Windows-x64-portable.zip` | Windows (sem instalar) |
| `MegaSinc-Premiere-Panel-1.8.4.zip` | Painel do Premiere (instalação manual) |

### Primeira abertura
- **Mac:** abra o `.dmg`, arraste o Mega Sinc para Aplicativos e, na primeira vez, clique com o botão direito no app → **Abrir** → **Abrir**.
- **Windows:** se o SmartScreen avisar, clique em **Mais informações → Executar assim mesmo**.

### Modo Projeto sem arquivos duplicados — 1.8.4
- **Antes:** no modo Projeto, o painel montava a sequência importando um XML, e o Premiere criava uma **cópia de cada clipe** no projeto (na pasta "Mega Sinc"), mesmo os que já estavam lá.
- **Agora:** a sequência nova é criada com os clipes que **já estão no projeto**, sem importar nada, do mesmo jeito que o modo Timeline faz. Ela nasce com as configurações da primeira câmera e fica na pasta "Mega Sinc".
- O modo Projeto ganhou os **ajustes ao vivo** do modo Timeline: áudio das câmeras, canais, corte ao vídeo, espaços vazios, ordem e cores das trilhas.
- Só num Premiere que não tenha essa função o painel volta ao XML, e avisa no relatório que foram criadas cópias.
- As cópias criadas por versões anteriores continuam no projeto e são usadas pelas sequências sincronizadas naquela época. Só apague a pasta depois de sincronizar de novo com a 1.8.4, se não precisar mais dessas sequências.

### Sincronizar mais rápido com mídia em servidor — 1.8.3
**Por que ficava lento (ex.: "lendo 2,5 MB/s da rede" numa rede gigabit):** em MOV, MP4 e MXF o Mega Sinc lê só o áudio, pulando o vídeo. Mas o áudio fica picotado no arquivo: o ffmpeg lê 32 kB, pula uns 200 kB, lê mais 32 kB… cerca de 1.800 pedidos pequenos por minuto de gravação. Servidor com HD mecânico, ainda mais com 8 arquivos sendo lidos ao mesmo tempo, gasta quase todo o tempo mexendo a cabeça do disco, e a leitura cai para poucos MB/s.
- **Leitura contínua:** em servidor que sofre com isso, o Mega Sinc lê o arquivo inteiro em sequência, em blocos de 4 MB (copia para o disco local, analisa a cópia e apaga). Lê mais dados, mas na velocidade cheia da rede.
- **Escolhe sozinho:** mede os dois jeitos em cada servidor e fica com o mais rápido. Na primeira vez num servidor, se a leitura com saltos estiver lenta, troca em ~3 segundos; depois lembra por 14 dias. Disco local, servidor rápido (SSD) e arquivos MTS continuam como estavam.
- Num servidor simulado com HD mecânico e rede gigabit, 8 arquivos de câmera: **123 s → 41 s** na primeira vez (de 3,9 MB/s para 88 MB/s), e menos ainda nas seguintes.
- O painel mostra quando está assim: "lendo 88,4 MB/s da rede (arquivo inteiro, em sequência)".
- Precisa de espaço livre no disco local do tamanho de até dois arquivos (mais 2 GB de folga); sem espaço, lê do jeito antigo.

### Painel do Premiere no Mac — 1.8.2
- **O app pergunta se quer instalar o painel** na primeira vez que abre num Mac com Premiere. Antes, no Mac, o painel só era instalado pelo menu Ajuda, e muita gente não achava.
- **Erros explicados:** se a pasta de extensões da Adobe não deixa gravar (às vezes o instalador da Adobe a cria com outro dono), o app mostra o comando que resolve. Se não conseguir liberar extensões no Premiere, também avisa, em vez de dizer que instalou.
- **Instalação manual pelo Terminal** descrita no README, para quando o app não abre no Mac.
- O teste automático agora instala o painel de verdade no Windows e nos dois Macs e confere cada arquivo.

### Leitura na rede — 1.8.1
**Por que a escuta em segundo plano estava lenta, mesmo em rede gigabit:** para não pesar no Premiere, o Mega Sinc limita a velocidade de leitura enquanto ouve. Esse limite usava uma opção do próprio ffmpeg que, na versão do ffmpeg que vai dentro do instalador, não funciona direito: pedindo 10 a 40 vezes o tempo real, ele lia só ~2 vezes. Medido no Windows e nos dois Macs: a escuta lia cerca de **2 MB/s**, qualquer que fosse a rede — uma hora de gravação levava ~30 minutos para ser ouvida. Isso vinha desde a 1.7.1 (a correção da 1.8.0 não chegou a valer no app instalado). Clicar em **Sincronizar** nunca teve esse limite.

- **Limite novo, que funciona em qualquer versão do ffmpeg.** Medido com o ffmpeg do instalador, em arquivo de câmera com 4 canais (o caso mais pesado): um minuto de gravação é ouvido em ~1,7 s no modo Normal (antes, ~29 s). Uma hora de gravação: ~2 minutos.
- **Você escolhe a velocidade** em ⚙ Configurações → *Velocidade da escuta em segundo plano*: **Leve** (até 12 MB/s na rede — para Wi-Fi, rede de 100 Mbit ou servidor muito usado), **Normal** (até 40 MB/s, cerca de um terço de um link gigabit) ou **Rápida** (sem limite, dois arquivos por vez).
- **Respeita o servidor:** se o servidor ou o disco não acompanha a velocidade pedida (por exemplo, um NAS de discos rígidos ocupado), o Mega Sinc percebe e passa a usar só metade do que ele está entregando (um terço no modo Leve), para o play do Premiere continuar com prioridade. O painel avisa: "ritmo reduzido: o servidor está no limite". Depois de alguns minutos ele mede de novo.
- **O painel mostra a leitura real**, enquanto ouve e enquanto sincroniza, por exemplo: "lendo 35,2 MB/s da rede". Assim dá para ver quanto o servidor entrega de verdade.
- **Limite medido, não estimado:** o Mega Sinc mede quanto lê de cada tipo de arquivo (em MOV, MP4 e MXF só o áudio é lido, cerca de 15% do arquivo; MTS/AVCHD precisa ser lido inteiro) e ajusta o limite sozinho.
- **Pausa mais rápida ao dar play:** enquanto ouve, o painel confere o Premiere a cada 1,5 s (antes, 4 s).
- Os dados de cada arquivo ficam guardados: os clipes já analisados não são abertos de novo no servidor.

### Revisão geral — 1.8.0
Revisão do app inteiro, com foco em nada dar errado dentro do Premiere.

**Nada some da sequência**
- Mídia offline ou de extensão desconhecida era descartada pelo motor sem aviso e, no modo Timeline, o clipe **sumia da sequência**. Agora volta no fim, marcado com ✖ e com o motivo.
- Sequência com títulos, gráficos, imagens, sequências aninhadas ou clipes cortados/repetidos: a cópia “(original)” é sempre guardada (mesmo com a opção desligada) e o relatório lista o que ficou só nela.
- Se nenhum clipe sincronizar, o painel explica o motivo e **não mexe na sequência**.
- Original offline com proxy anexado: o áudio é analisado pelo proxy.

**Premiere**
- Clipes colocados **exatamente nos quadros** da sequência (antes podiam cair entre quadros).
- Ao cancelar ou pausar, o ffmpeg ficava rodando sozinho no Windows e segurava o arquivo de análise: a sincronização seguinte podia falhar com "arquivo em uso". Agora ele é encerrado junto.
- A escuta em segundo plano das versões 1.7.1/1.7.2 ficou lenta demais (quase tempo real) e usava um modo do Windows que limita a memória do processo: corrigido — volta a ser rápida sem pesar no Premiere.
- "Cortado ao vídeo": só apaga o áudio depois de conferir que o corte foi feito (antes, se o corte falhasse, podia apagar o clipe inteiro); funciona com timecode drop-frame e com sequências que não começam em 00:00:00:00.
- O marcador "✖ Não sincronizados" não se acumula mais a cada ajuste; ajustes feitos em sequência rápida não são mais ignorados.
- A limpeza de trilhas vazias é conferida: se o Premiere remover uma trilha com clipes, o relatório avisa.
- App e painel conferem a versão um do outro: o painel se atualiza sozinho quando o app é mais novo (comum no Mac) e avisa quando o app é mais antigo. Instalar o painel com o Premiere aberto não corre mais o risco de deixá-lo vazio.
- Instalador do Windows: o painel é garantido no perfil de quem usa o computador, mesmo quando a instalação é autorizada por outra conta de administrador.

**Motor**
- Duas câmeras copiadas para a **mesma pasta** (ex.: dois celulares IMG_xxxx, duas Lumix) não sincronizavam nada. Agora os aparelhos são reconhecidos pela numeração e pelo horário gravado nos arquivos e separados; uma câmera só nunca gera sincronia falsa.
- Análise guardada à prova de interrupção: um arquivo de análise quebrado deixava o clipe com erro até limpar o cache. Limite de 12 GB para a análise salva.
- XML para o Premiere com mídia em servidor (`\\servidor\pasta`) e unidades mapeadas.

### Correções da 1.7.2 (mídia em servidor)
- A análise em segundo plano **pausa sozinha enquanto você dá play ou arrasta a agulha** no Premiere e volta uns segundos depois de parar, continuando do arquivo onde estava.
- Mídia em servidor de rede (`\\servidor\...`, unidade mapeada ou volume SMB no Mac) é detectada e a leitura em segundo plano cai para ~12 MB/s, deixando a rede livre para o Premiere.

### Correções da 1.7.1 (Premiere travando no Windows)
- Painel: a análise em segundo plano lia a timeline inteira do Premiere a cada 4 segundos, mesmo sem mudança nenhuma. Como os scripts do painel rodam junto com a interface do Premiere, em sequências grandes isso causava engasgos e travadas. Agora o painel só confere uma "assinatura" leve (quantos clipes há em cada trilha) e lê a timeline uma única vez quando ela muda e para de mexer.
- Análise em segundo plano bem mais leve: um arquivo por vez, prioridade mínima de CPU **e de disco** (no Windows, modo de segundo plano do sistema) e leitura limitada a ~30 MB/s, para não disputar a mídia com o play do Premiere — principalmente com mídia em servidor de rede.
- Clicar em **Sincronizar** continua usando velocidade total.

### Novidades da 1.7.0
- Painel: **aviso de versão nova**. Quando sair uma atualização, aparece uma faixa amarela no topo com o botão **Baixar**; em ⚙ Configurações → Versão dá para procurar na hora. O ✕ esconde o aviso até a próxima versão.
- Painel: novo ajuste **Canais das câmeras** no relatório: **Todos**, **Só 1 e 2** ou **Só o 1**. As trilhas dos outros canais somem e a timeline fica mais limpa (ex.: duas câmeras em A1–A4 em vez de A1–A8). Ajustável ao vivo e lembrado para as próximas vezes.
- Painel: todas as trilhas de áudio ganham nome (CAM 01, CAM 01 · 2…) e os nomes acompanham a remoção de trilhas vazias (antes podiam ficar trocados com o áudio das câmeras apagado).

### Novidades da 1.6.2
- Painel: novo ajuste **Espaços vazios** no relatório. Em **Fechados** (padrão), cada grupo de clipes que gravou junto é encostado no anterior com 2 s de respiro, sem mudar a sincronia dentro do grupo; acaba aquela sequência espalhada por 30 min com buracos. **Tempo real** mantém as posições pelo horário real da gravação. Dá para trocar ao vivo depois de sincronizar.

### Correções da 1.6.1
- Painel: no Premiere a cópia de segurança da sequência ficava ativa e as trilhas novas eram criadas nela (erro "fora da trilha esperada"); agora a sequência sincronizada volta a ser a ativa antes de mexer nas trilhas
- Uma única cópia "(original)" por sequência, guardada na bin "Mega Sinc – originais" (não acumula "Cópia de Cópia de…")
- Segunda tentativa de criar trilhas e orientação no relatório se o Premiere não permitir

### Novidades da 1.6 (painel do Premiere)
- **Visual compacto**: um botão grande SINCRONIZAR; relatório depois da sincronia; configurações na engrenagem
- **Análise em segundo plano**: o painel "ouve" os clipes assim que entram na sequência — o clique sincroniza em segundos
- **Ajustes ao vivo** no relatório: áudio das câmeras (Mantido/Mudo/Apagado), áudio dos gravadores cortado ao vídeo (experimental), Sincronizada/Original, ordem e cor das trilhas por aparelho
- **Criar multicâmera** com um clique (sequência aninhada; ativa por script quando a versão permitir)
- Análise salva: ver tamanho e limpar

### Novidades da 1.5
- **Sincronia só pelo áudio mais forte**: correspondências fracas (pouca sobreposição, áudio baixo) são aceitas quando a análise fina (GCC-PHAT) confirma o alinhamento
- **Grupos isolados**: pares/grupos que sincronizam entre si, mas não têm áudio em comum com o resto, vão para a timeline em blocos separados ("bloco 2", "bloco 3"…), já sincronizados — em vez de ficarem vermelhos
- **Painel (modo Timeline)**: câmeras com vários canais de áudio (ex.: 4 canais) ganham um bloco de trilhas próprio (CAM 01 em V1/A1–A4, CAM 02 em V2/A5–A8, gravador depois); conferência de trilha ao final; aparelhos em ordem de nome
- Horário das câmeras agora é opcional e desligado por padrão no painel
- Corrigidos acentos quebrados no relatório do painel no Windows

### Novidades da 1.4
- **Painel do Premiere — modo Timeline**: jogue todos os clipes numa sequência, clique em Sincronizar e o Mega Sinc reorganiza essa mesma sequência (uma trilha por câmera/gravador, tudo sincronizado, sem duplicar clipes no projeto)
- Os que não sincronizarem vão para o fim, com ✖ no nome e marcador vermelho; cópia da sequência original guardada antes

### Novidades da 1.3
- **Painel do Adobe Premiere Pro**: selecione clipes ou bins no Projeto, clique em Sincronizar e a sequência sincronizada é criada e aberta no Premiere; relatório com falhas em vermelho
- Instalação do painel pelo app (Ajuda › Instalar painel do Premiere Pro…) ou pelo instalador do Windows

### Novidades da 1.2
- **Duas ou mais câmeras sem gravador** (muitos clipes curtos): usa o horário de gravação de cada câmera para descartar correspondências falsas (ex.: música repetitiva), procurar clipes difíceis perto da posição prevista e posicionar pares/grupos isolados — sem sobreposições impossíveis na mesma câmera
- Clipes sem áudio em comum com nenhuma outra câmera ficam **listrados**, posicionados pelo horário
- Avisos vão para o painel Detalhes (sem janelas travando a tela)
- Faixas com prefixo curto (ex.: "P1458…") recebem o nome da pasta (ex.: "CAM 01")

### Novidades da 1.1
- **Player**: ▶ Ouvir (barra de espaço) toca a timeline sincronizada; M (mudo) e S (solo) por faixa
- **Ajuste manual**: arraste clipes na horizontal, posicione os vermelhos à mão, ← → move 1 quadro, Ctrl+Z desfaz
- **Timecode**: sincronizar só por timecode ou áudio + timecode
- **Canal de análise** por faixa (ex.: lapela no canal 2)
- **Multicâmera**: clipe multicâmera para Final Cut Pro e DaVinci Resolve; opção de silenciar o áudio das câmeras

### Recursos
- Agrupamento automático por câmera/gravador
- Sincronização com precisão abaixo de 1 ms e detecção/correção de drift
- Exporta XML para Premiere Pro, FCPXML para Final Cut Pro e DaVinci Resolve
- Gera vídeos com o áudio do gravador já sincronizado
- Clipes que não sincronizam ficam destacados em vermelho
